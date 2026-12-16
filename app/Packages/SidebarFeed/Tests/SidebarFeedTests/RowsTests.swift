import Foundation
import Testing
import KoModel

private let away = 99
private let rootID = SidebarRow.ID.pane(SessionID(number: 0), PaneID(number: 0))
private func numbers(_ rows: [SidebarRow]) -> [UInt32] { rows.compactMap { $0.target?.pane.number } }
private func programs(_ rows: [SidebarRow]) -> [String] { rows.filter { if case .program = $0.id { true } else { false } }.map(\.title) }

@Test func tiledChildrenStayVisibleAtRootDepthAndFloatsHaveNoRows() {
    guard case .item(let floating, _) = pane(2, window: 0, parent: 0, records: [.blocked(.init(id: "float/task"))]) else { return }
    let nodes = [group(0, [pane(1, window: 0, parent: 0), pane(0), pane(3, window: 0, parent: 2)])]
    for focus in [away, 0, 1, 2, 3] {
        let snapshot = makeSnapshot(nodes, client: focus, window: 0, floats: [floating])
        let rows = sidebarRows(snapshot)
        #expect(numbers(rows) == [1, 0, 3])
        #expect(rows.filter { $0.target != nil }.map(\.indent) == [0, 0, 0])
        #expect(rows.allSatisfy { $0.hidden.isEmpty })
        #expect(programs(rows).isEmpty)
        #expect(visibleSidebarRow(for: floating.id, in: rows, projection: PaneProjection(snapshot)) == nil)
    }
}





@Test func recordLabelsReachRows() throws {
    let records = try JSONDecoder().decode([KoSchema.ProgramRecord].self, from: Data(#"[{"id":"","state":"idle","label":"root"},{"id":"a","state":"idle","label":"3"},{"id":"a/b","state":"working","label":"99+"}]"#.utf8))
    let snapshot = makeSnapshot([pane(0, records: records)], client: away)
    let expanded = sidebarRows(snapshot, expanded: snapshot.sidebarRowIDs)
    #expect(expanded.map(\.label) == [nil, "3", "99+"])
}

@Test func recordColoursReachRows() throws {
    let records = try JSONDecoder().decode([KoSchema.ProgramRecord].self, from: Data(#"[{"id":"a","state":"idle","colour":3},{"id":"a/b","state":"working","colour":5}]"#.utf8))
    let snapshot = makeSnapshot([pane(0, records: records)], client: away)
    let expanded = sidebarRows(snapshot, expanded: snapshot.sidebarRowIDs)
    #expect(expanded.map(\.colour) == [nil, 3, 5])
}

@Test func recordsStayFoldedWhenPaneFocusChanges() {
    let records: [KoSchema.ProgramRecord] = [.working(.init(id: "a")), .done(.init(id: "a/b"))]
    for focus in [away, 0, 1] {
        #expect(programs(sidebarRows(makeSnapshot([pane(0, records: records), pane(1)], client: focus))).isEmpty)
    }
}

@Test func pageProgramRowsKeepTheirReportTitleAndRootCloseability() {
    let records: [KoSchema.ProgramRecord] = [.idle(.init(closeable: true, id: "")), .working(.init(id: "task"))]
    let node = pane(0, title: "Configuration", lifecycle: .live(.host(.init(pane: .program(.init(report: report(working(25), msg: "Saving")))))), records: records, mark: .running)
    let rows = sidebarRows(makeSnapshot([node]), expanded: [.pane(SessionID(number: 0), PaneID(number: 0))])
    #expect(rows.first?.title == "Configuration")
    #expect(rows.first?.secondText == "Saving 25%")
    if case .item(let item, _) = node {
        #expect(item.pane.rootCloseable)
        #expect(!item.acceptsRootClose)
    }
}

@Test func paneAndProgramRowsKeepTheirIndent() {
    let tree = [pane(0, lifecycle: agent(working(), msg: "busy"), records: [.working(.init(id: "a"))]), pane(1, parent: 0)]
    let rows = sidebarRows(makeSnapshot(tree, client: 0), expanded: [rootID])
    let content = rows
    #expect(content.count == 3)
    #expect(content.map(\.indent) == [0, 1, 0])
}

@Test func secondLineIsActivityElseNone() {
    let report = report(working(), msg: "Building")
    let cases: [(Lifecycle, SidebarRow.SecondLine)] = [
        (agent(working(), msg: "Thinking"), .activity("Thinking")),
        (agent(working()), .none),
        (terminal(), .none),
        (terminal(running(), report: report), .none),
        (remote(.terminal(.init(interactive: true, status: shell()))), .none),
        (.ended(.exited(.init(code: 2))), .activity("exited with code 2")),
        (.ended(.exited(.init(code: 0))), .none),
        (.lingering(.exited(.init(code: 2))), .none)
    ]
    for (lifecycle, expected) in cases {
        let rows = sidebarRows(makeSnapshot([pane(0, cwd: "/work", lifecycle: lifecycle)]))
        #expect(rows[0].second == expected)
    }
}

@Test func recordRowsKeepTheirMessageAfterSeen() {
    let records: [KoSchema.ProgramRecord] = [.done(.init(id: "d")), .error(.init(id: "e", msg: "boom"))]
    let rows = sidebarRows(makeSnapshot([pane(0, records: records, recordsSeen: true)]), expanded: [rootID])
    #expect(rows[1].status == .quiet)
    #expect(rows[2].second == .record(msg: "boom"))
    #expect(rows[2].status == .quiet)
    #expect(rows[1].second == .record(msg: nil))
}





@Test func foldedRecordCirclesSummarizeDescendantRecords() {
    let snapshot = makeSnapshot([pane(0, records: [
        .done(.init(id: "a")), .idle(.init(id: "a/b")), .working(.init(id: "a/b/c")),
        .done(.init(id: "a/d")), .working(.init(id: "a/e")), .error(.init(id: "a/e/f")), .blocked(.init(id: "a/x"))
    ])], client: away)
    let rows = sidebarRows(snapshot)
    let row = rows[1]
    #expect(row.status == .done)
    let hidden = row.hidden
    #expect(hidden == [
        .init(status: .error),
        .init(status: .running),
        .init(status: .quiet)
    ])
}

@Test func markedRecordRevealsOnlyItsPath() {
    let records: [KoSchema.ProgramRecord] = [
        .working(.init(id: "a")), .working(.init(id: "a/b", selection: .selected)),
        .working(.init(id: "a/b/c")), .working(.init(id: "other"))
    ]
    let rows = sidebarRows(makeSnapshot([pane(0, records: records)], client: 0), shown: [.init(number: 0): .record("a/b")])
    #expect(programs(rows) == ["a", "a/b"])
    #expect(rows[0].hidden == [.init(status: .running)])
    #expect(rows[2].hidden == [.init(status: .running)])
}

@Test func explicitFoldsAreIndependentAndForcedPathsDoNotOpenChildren() {
    let branch = SidebarRow.ID.program(.init(number: 0), .init(number: 0), Data("a".utf8))
    let tree = [pane(0, records: [.working(.init(id: "a")), .working(.init(id: "a/b")), .working(.init(id: "other"))])]
    let snapshot = makeSnapshot(tree)
    #expect(programs(sidebarRows(snapshot, expanded: [branch])).isEmpty)
    let opened = sidebarRows(snapshot, expanded: [rootID, branch])
    #expect(programs(opened) == ["a", "a/b", "other"])
    #expect(opened[0].disclosure == .branch(expanded: true, hidden: []))
    #expect(opened[2].disclosure == .none)
    #expect(programs(sidebarRows(snapshot, expanded: [rootID])) == ["a", "other"])
    #expect(sidebarRows(snapshot, expanded: [rootID, branch]) == opened)
    let waiting = makeSnapshot([pane(0, records: [.working(.init(id: "a")), .blocked(.init(id: "a/b")), .working(.init(id: "a/b/c")), .working(.init(id: "other"))])])
    let forced = sidebarRows(waiting)
    #expect(programs(forced) == ["a", "a/b"])
    #expect(forced[0].disclosure == .branch(expanded: false, hidden: [.init(status: .running)]))
    #expect(forced[1].disclosure == .branch(expanded: false, hidden: []))
    #expect(forced[2].hidden == [.init(status: .running)])
    #expect(programs(sidebarRows(snapshot)).isEmpty)
    let marked = makeSnapshot([pane(0, records: [.working(.init(id: "a", selection: .selected)), .working(.init(id: "a/b")), .working(.init(id: "other"))])])
    let shown: [PaneID: ShownRecord] = [marked.client.pane: .record("a")]
    #expect(programs(sidebarRows(marked, shown: shown)) == ["a"])
    #expect(programs(sidebarRows(marked, expanded: [branch], shown: shown)) == ["a", "a/b"])
    #expect(snapshot.sidebarRowIDs.contains(branch))
}

@Test func aFoldedRecordSelectionUsesItsNearestVisibleAncestor() {
    let records: [KoSchema.ProgramRecord] = [.working(.init(id: "a")), .working(.init(id: "a/b"))]
    let session = SessionID(number: 0)
    let leaf = SidebarRow.ID.program(session, PaneID(number: 0), Data("a/b".utf8))
    let open = makeSnapshot([pane(0, records: [.working(.init(id: "a", selection: .selected)), .working(.init(id: "a/b"))] )], client: 0)
    let viewed = makeSnapshot([pane(0, records: records)], client: 0)
    #expect(sidebarRows(open, expanded: [rootID, .program(.init(number: 0), .init(number: 0), Data("a".utf8))]).contains { $0.id == leaf })
    #expect(visibleSidebarRow(replacing: leaf, in: sidebarRows(viewed, expanded: [rootID]), projection: PaneProjection(viewed)) == 1)
    let elsewhere = makeSnapshot([pane(0, records: records)], client: away)
    #expect(visibleSidebarRow(replacing: leaf, in: sidebarRows(elsewhere), projection: PaneProjection(elsewhere)) == 0)
}

@Test func aPaneSelectionNeverUsesItsLifetimeParent() {
    let snapshot = makeSnapshot([pane(0), pane(1, parent: 0), pane(2, parent: 1)], client: 2)
    let projection = PaneProjection(snapshot)
    let rows = sidebarRows(snapshot)
    #expect(visibleSidebarRow(for: PaneID(number: 2), in: rows, projection: projection) == 2)
    #expect(visibleSidebarRow(for: PaneID(number: 2), in: Array(rows.prefix(2)), projection: projection) == nil)
    #expect(visibleSidebarRow(for: PaneID(number: 99), in: rows, projection: projection) == nil)
}

@testable import SidebarFeed

private func fixture(client: Int = 0, sessions: [Int] = [0], grouped: Bool = false, descendants: Bool = false, records: [KoSchema.ProgramRecord] = [], serial: Int = 7) -> Snapshot {
    func item(_ id: Int, _ window: Int, tail: String = "", lifecycle: Lifecycle? = nil) -> Node {
        let lifecycle = lifecycle ?? agent(id == 2 ? waiting() : working(), msg: tail.isEmpty ? nil : tail)
        return pane(id, window: window, title: "pane-\(id)", lifecycle: lifecycle,
                    records: id == 0 ? records : [], serial: serial)
    }
    let nodes: [Node] = grouped
        ? [group(0, descendants
            ? [item(0, 0), item(1, 0, tail: "child"), item(2, 0), item(5, 0, tail: "parent"), item(3, 0), item(6, 0)]
            : [item(0, 0), item(5, 0)])]
        : [item(0, 0), item(5, 5), item(1, 1, tail: "working", lifecycle: koaAgent(working(), msg: "working")),
           item(2, 2, lifecycle: terminal(running(), report: report(waiting()))), item(3, 3, lifecycle: terminal(running())),
           item(4, 4, lifecycle: terminal(running()))]
    return makeSnapshot(nodes, client: client, window: grouped ? 0 : nil, sessions: sessions)
}

@Test func visibleWindowBlockSlices() {
    let single = sidebarRows(makeSnapshot([pane(0)]))
    #expect(single.map(\.grouped) == [false])
    let snapshot = fixture(client: 2, grouped: true, descendants: true, records: [.working(.init(id: "task"))])
    let rows = renderedRows(snapshot)
    let block = rows.filter { $0.root == WindowID(number: 0) }
    #expect(block.first?.grouped == true)
    #expect(block.last?.grouped == true)
    #expect(block.dropFirst().dropLast().allSatisfy { $0.grouped })
    #expect(!block.contains { if case .program = $0.kind { true } else { false } })
    let parent = makeSnapshot([pane(0), pane(1, parent: 0)], client: 1)
    let folded = sidebarRows(parent)
    #expect(folded.map(\.grouped) == [false, false])
    #expect(renderedRows(parent).map(\.grouped) == [false, false])
    let sessions = renderedRows(fixture(sessions: [0, 1], grouped: true))
    let current = sessions.filter { $0.id.session == SessionID(number: 0) && $0.root == WindowID(number: 0) }
    #expect(current.map(\.grouped) == [true, true])
    #expect(sessions.filter { $0.id.session != SessionID(number: 0) || $0.root != WindowID(number: 0) }.allSatisfy { !$0.grouped })
}

@Test func onlyTheShownSessionHasRows() {
    let rows = renderedRows(fixture(sessions: [0, 1]))
    #expect(rows.count == 6)
    #expect(rows.allSatisfy { $0.id.session == SessionID(number: 0) })
    #expect(rows.allSatisfy { $0.target != nil })
    #expect(numbers(rows) == [0, 5, 1, 2, 3, 4])
}

@Test func groupedPanesStayContiguous() throws {
    let rows = renderedRows(fixture(grouped: true))
    #expect(rows.count == 2)
    #expect(rows.allSatisfy { $0.target != nil })
    #expect(rows.filter(\.focused).count == 1)
}

@Test func scopeUsesShownSessionAndShortcutOrderInsteadOfFloatFocus() {
    guard case .item(let floating, _) = pane(9) else { return }
    let snapshot = makeSnapshot([pane(0), group(1, [pane(1), pane(3, window: 1)])], client: 9, clientSession: 1, sessions: [0, 1], floats: [floating])
    let scope = SidebarScope(session: SessionID(number: 0), presentation: .selected(window: WindowID(number: 1), pane: snapshot.client),
                             windows: [9, 1, 0].map { WindowID(number: UInt32($0)) })
    let rows = SidebarFeed.sidebarRows(snapshot, scope: scope, expanded: [])
    #expect(numbers(rows) == [1, 3, 0])
    #expect(rows.map(\.placement) == [.first(number: 2), .following, .first(number: 3)])
    #expect(rows.map(\.grouped) == [true, true, false])
    #expect(rows.allSatisfy { $0.id.session == scope.session && !$0.focused })
    #expect(SidebarFeed.sidebarRows(snapshot, scope: nil, expanded: []).isEmpty)
}

@Test func unselectedSessionHasNoFocusOrBlock() {
    let snapshot = makeSnapshot([pane(0, lifecycle: koaAgent(), records: [.working(.init(id: "job"))]), pane(1)])
    let scope = SidebarScope(session: snapshot.client.session, presentation: .unselected,
                             windows: [WindowID(number: 0), WindowID(number: 1)])
    let rows = SidebarFeed.sidebarRows(snapshot, scope: scope, expanded: [])
    #expect(rows.allSatisfy { !$0.focused && !$0.grouped })
    #expect(rows.filter { $0.indent == 0 }.map(\.placement) == [.first(number: 1), .first(number: 2)])
}

@Test func selectedScopeOwnsPaneFocusInsteadOfDirectoryClient() {
    let snapshot = makeSnapshot([pane(0), pane(1)], client: 0)
    let scope = SidebarScope(session: snapshot.client.session,
                             presentation: .selected(window: WindowID(number: 1), pane: .init(session: snapshot.client.session, window: WindowID(number: 1), pane: PaneID(number: 1))),
                             windows: [WindowID(number: 0), WindowID(number: 1)])
    let rows = SidebarFeed.sidebarRows(snapshot, scope: scope, expanded: [])
    #expect(rows.map(\.focused) == [false, true])
    #expect(rows.map(\.grouped) == [false, false])
}

@Test func sessionSummaryCountsPanesNotRecordsAndSortsStatuses() {
    let snapshot = makeSnapshot([
        pane(0, lifecycle: terminal()),
        pane(1, lifecycle: agent(working()), mark: .running),
        pane(2, lifecycle: agent(waiting()), mark: .waiting),
        pane(3, lifecycle: .ended(.exited(.init(code: 1)))),
        pane(4, lifecycle: koaAgent(), records: [.working(.init(id: "a")), .blocked(.init(id: "b"))])
    ])
    #expect(sidebarSessionSummary(snapshot, session: snapshot.client.session).map(\.status) == [.error, .waiting, .running, .quiet, .quiet])
}

@Test func runningAgentsUseWorkingStatus() {
    let records: [KoSchema.ProgramRecord] = [.working(.init(id: "agent", promptable: true)), .working(.init(id: "job"))]
    let rows = sidebarRows(makeSnapshot([pane(0, lifecycle: koaAgent(working()), records: records, mark: .running)]), expanded: [rootID])
    #expect(rows.map(\.status) == [.working, .working, .running])
    #expect(SidebarRow.Status.working.folded == .running)
    let shell = sidebarRows(makeSnapshot([pane(0, lifecycle: terminal(running()), mark: .running)]))
    #expect(shell.map(\.status) == [.running])
    let agentAndJob = makeSnapshot([group(0, [pane(0, lifecycle: agent(working()), mark: .running), pane(1, window: 0, lifecycle: terminal(running()), mark: .running)])])
    let status = sidebarWindows(agentAndJob, projection: PaneProjection(agentAndJob), session: SessionID(number: 0), surviving: [WindowID(number: 0)]).statuses[WindowID(number: 0)]
    #expect(status == .working)
}

@Test func secondLineNormalizesNewlinesAndOmitsQuietRecordWords() {
    let snapshot = makeSnapshot([pane(0, lifecycle: agent(working(), msg: "one\ntwo"), records: [.working(.init(id: "task"))])])
    #expect(sidebarRows(snapshot, expanded: [rootID]).map(\.secondText) == ["one two", ""])
}

@Test(arguments: [nil, "", "  ", "\n\t"] as [String?])
func recordSecondLineOnlyFallsBackToBlockedWord(msg: String?) {
    let records: [KoSchema.ProgramRecord] = [
        .blocked(.init(id: "blocked", msg: msg)),
        .done(.init(id: "done", msg: msg)),
        .error(.init(id: "error", msg: msg)),
        .idle(.init(id: "idle", msg: msg)),
        .working(.init(id: "running", msg: msg)),
        .working(.init(id: "working", msg: msg, promptable: true))
    ]
    for seen in [false, true] {
        let rows = sidebarRows(makeSnapshot([pane(0, lifecycle: koaAgent(), records: records, recordsSeen: seen)]), expanded: [rootID]).dropFirst()
        #expect(rows.map(\.status) == [.waiting, seen ? .quiet : .done, seen ? .quiet : .error, .quiet, .running, .working])
        #expect(rows.map(\.secondText) == ["needs your input", "", "", "", "", ""])
    }
}

@Test func aDisplayedRecordMakesAnActiveWindowBlock() {
    let rows = sidebarRows(makeSnapshot([pane(0, records: [.working(.init(id: "task"))])]), expanded: [rootID])
    #expect(rows.map(\.grouped) == [true, true])
}

@Test func everyTiledPaneStaysVisibleInLayoutOrder() throws {
    let rows = renderedRows(fixture(client: 2, grouped: true, descendants: true))
    let panes = rows.filter { $0.target != nil }
    #expect(panes.map { $0.target!.pane } == [0, 1, 2, 5, 3, 6].map { PaneID(number: UInt32($0)) })
    #expect(panes.map(\.indent) == [0, 0, 0, 0, 0, 0])
    let sibling = renderedRows(fixture(client: 3, grouped: true, descendants: true)).filter { $0.target != nil }
    #expect(sibling.map { $0.target!.pane } == [0, 1, 2, 5, 3, 6].map { PaneID(number: UInt32($0)) })
    #expect(sibling.map(\.indent) == [0, 0, 0, 0, 0, 0])
    #expect(rows.filter(\.focused).count == 1)
    #expect(Set(rows.map(\.id)).count == rows.count)
}

@Test(arguments: [(false, false), (false, true), (true, false)])
func paneFocusAndIndentMatrix(_ nested: Bool, _ multi: Bool) throws {
    let lifecycle = agent(working())
    let leaf = pane(1, lifecycle: lifecycle)
    let node = multi ? group(1, [leaf, pane(2, window: 1, lifecycle: lifecycle)]) : leaf
    let snapshot = makeSnapshot(nested ? [pane(0, lifecycle: lifecycle), node] : [node], client: 1)
    let row = try #require(renderedRows(snapshot).first { $0.target?.pane == PaneID(number: 1) })
    #expect(row.indent == 0)
    #expect(row.focused)
    #expect(renderedRows(snapshot).filter(\.focused).count == 1)
}

@Test func singleSessionKeepsIdentity() throws {
    let rows = renderedRows(fixture(sessions: [0, 1]))
    let singleSession = renderedRows(fixture(sessions: [0]))
    #expect(singleSession == rows.filter { $0.id.session == SessionID(number: 0) })
    #expect(renderedRows(fixture(sessions: [])).isEmpty)
    #expect(Set(rows.map(\.id)).count == rows.count)
    #expect(rows.filter { $0.focused }.count == 1)
}

@Test func paneTargetsAndCaptions() throws {
    let panes = renderedRows(fixture(client: 2)).filter { $0.target != nil }
    #expect(panes.allSatisfy { if case .pane = $0.kind { return true }; return false })
    #expect(panes.first { $0.title == "@pane-1" }?.second == .activity("working"))
}

@Test func displayOnlyAgentPrefix() throws {
    let cases: [(Lifecycle, String, String)] = [
        (koaAgent(idle()), "Ada", "@Ada"),
        (agent(idle()), "Ada", "Ada"),
        (agent(), "@Ada", "@Ada"),
        (remote(.agent(.init(name: "pi", status: report(idle())))), "Ada", "Ada"),
        (.ended(.exited(.init(code: 0))), "Ada", "Ada"),
        (terminal(.unknown), "zsh", "zsh"),
        (terminal(), "~/src/kido", "Terminal"),
        (remote(.terminal(.init(interactive: true, status: shell()))), "ssh", "ssh alice@devbox"),
        (.live(.ssh(.init(destination: "@host", foreground: 1, pane: .terminal(.init(interactive: true, status: shell()))))), "ssh", "ssh @host"),
        (.ended(.exited(.init(code: 2))), "monitor", "monitor")
    ]
    for (lifecycle, title, expected) in cases {
        let snapshot = makeSnapshot([pane(0, title: title, lifecycle: lifecycle)])
        let row = try #require(renderedRows(snapshot).first { $0.target != nil })
        #expect(row.title == expected)
        #expect(sidebarWindows(snapshot, projection: PaneProjection(snapshot), session: SessionID(number: 0), surviving: [WindowID(number: 0)],
                               activePanes: [WindowID(number: 0): PaneID(number: 0)]).labels[WindowID(number: 0)] == expected)
    }
}

@Test func composedLabelsCaptionsAndStatuses() throws {
    let failedReport = report(idle(outcome(4, .failure)), msg: "Build failed")
    let cases: [(Lifecycle, String, Bool, SidebarRow.Status, KoSchema.Mark, String, String?)] = [
        (terminal(), "Terminal", true, .quiet, .none_, "idle", nil),
        (terminal(.pending(.init(last: nil))), "Terminal", true, .quiet, .none_, "idle", nil),
        (terminal(.pending(.init(last: .init(code: 130, command: "false", endedAt: since + 1, startedAt: since)))), "Terminal", true, .error, .failed, "failed", nil),
        (terminal(exited(0)), "Terminal", true, .done, .done, "done", nil),
        (terminal(exited(130)), "Terminal", true, .error, .failed, "failed", nil),
        (terminal(report: report(idle())), "Terminal", true, .quiet, .none_, "idle", nil),
        (terminal(report: failedReport), "Terminal", true, .error, .failed, "failed", nil),
        (terminal(.unknown), "zsh", false, .quiet, .none_, "idle", nil),
        (terminal(.unknown, report: report(idle(outcome(2, .success)), msg: "Built")), "zsh", false, .done, .done, "done", nil),
        (terminal(running(nil, fullscreen: true)), "zsh", false, .quiet, .none_, "idle", nil),
        (terminal(running(nil)), "zsh", false, .running, .running, "running", nil),
        (remote(.terminal(.init(interactive: true, status: shell(running(nil))))), "ssh alice@devbox", false, .running, .running, "running", nil),
        (remote(.terminal(.init(interactive: true, status: shell(running("nvim", fullscreen: true))))), "ssh alice@devbox", false, .running, .running, "running", nil),
        (terminal(running("nvim", fullscreen: true), report: report(waiting(.auth), msg: "Login required")), "zsh", false, .waiting, .waiting, "waiting", nil),
        (terminal(running()), "make", false, .running, .running, "running", nil),
        (terminal(running("")), "zsh", false, .running, .running, "running", nil),
        (terminal(running(), report: report(working(42), msg: "Building")), "zsh", false, .running, .running, "running", nil),
        (terminal(exited(1), report: report(waiting(.auth), msg: "Login required")), "zsh", false, .waiting, .waiting, "waiting", nil),
        (remote(.terminal(.init(interactive: true, status: shell(running())))), "ssh alice@devbox: make", false, .running, .running, "running", nil),
        (remote(.terminal(.init(interactive: false, status: shell(running())))), "ssh alice@devbox", false, .running, .running, "running", nil),
        (remote(.terminal(.init(interactive: true, status: shell(running(), report: report(working()))))), "ssh alice@devbox", false, .running, .running, "running", nil),
        (remote(.terminal(.init(interactive: true, status: shell(exited(2))))), "ssh alice@devbox", false, .error, .failed, "failed", nil),
        (agent(working(42), msg: "Thinking"), "zsh", false, .working, .running, "running", "Thinking 42%"),
        (agent(waiting(.permission), msg: "Approve deployment"), "zsh", false, .waiting, .waiting, "waiting", "Approve deployment"),
        (agent(idle(outcome(17, .success)), msg: "Finished"), "zsh", false, .done, .done, "done", "Finished"),
        (agent(idle(outcome(18, .failure)), msg: "Failed"), "zsh", false, .error, .failed, "failed", "Failed"),
        (.ended(.exited(.init(code: 0))), "zsh", false, .done, .none_, "gone, completed", nil),
        (.ended(.exited(.init(code: 2))), "zsh", false, .error, .none_, "gone, exited with code 2", "exited with code 2"),
        (.ended(.signaled(.init(signal: 9))), "zsh", false, .error, .none_, "gone, killed by signal 9", "killed by signal 9"),
        (.lingering(.exited(.init(code: 0))), "zsh", false, .endedClean, .none_, "gone, exited", nil),
        (.lingering(.exited(.init(code: 2))), "zsh", false, .endedFailed, .none_, "gone, exited with code 2", nil),
    ]
    for (lifecycle, title, quiet, status, mark, description, activity) in cases {
        let snapshot = makeSnapshot([pane(0, title: "zsh", lifecycle: lifecycle, mark: mark)])
        let row = try #require(renderedRows(snapshot).first { $0.target != nil })
        #expect(row.title == title)
        #expect(row.quietShell == quiet)
        if case .live(let kind) = lifecycle, case .terminal(let shell) = kind.local, case .pending(let exit) = shell.phase,
           case .item(let item, _) = snapshot.sessions[0].nodes[0] {
            #expect(item.lastCommand == exit.last)
        }
        #expect(row.status == status)
        #expect(row.indicatorDescription == description)
        #expect(row.second == activity.map { .activity($0) } ?? .none)
        #expect(sidebarWindows(snapshot, projection: PaneProjection(snapshot), session: SessionID(number: 0), surviving: [WindowID(number: 0)]).statuses[WindowID(number: 0)] == status.mergingTabStatus(.quiet))
    }
}

@Test func navigationOrderAndFallback() throws {
    let snapshot = fixture(client: 2, sessions: [0, 1])
    let panes = renderedRows(snapshot).compactMap(\.target)
    #expect(panes.map(\.pane) == [0, 5, 1, 2, 3, 4].map { PaneID(number: UInt32($0)) })
    #expect(panes.first == Snapshot.Position(session: SessionID(number: 0), window: WindowID(number: 0), pane: PaneID(number: 0)))
    #expect(renderedRows(fixture(sessions: [])).compactMap(\.target).isEmpty)
}

@Test func programRowsOrderingGeometryAndNavigation() throws {
    let records: [KoSchema.ProgramRecord] = [
        .idle(.init(id: "z", title: "")),
        .error(.init(id: "a-")),
        .blocked(.init(id: "a/missing/leaf", msg: "Record-only caption")),
        .working(.init(id: "a", title: "Record-only title")),
        .blocked(.init(id: "a/child")),
        .idle(.init(id: "é")), .idle(.init(id: "é")),
        .working(.init(id: "", title: "Root"))
    ]
    let snapshot = fixture(grouped: true, descendants: true, records: records)
    let rows = renderedRows(snapshot, expanded: snapshot.sidebarRowIDs)
    let programs = rows.filter { if case .program = $0.id { true } else { false } }
    #expect(programs.map(\.title) == ["z", "a-", "Record-only title", "a/missing/leaf", "a/child", "é", "é"])
    #expect(programs.map(\.indent) == [1, 1, 1, 2, 2, 1, 1])
    #expect(programs.allSatisfy { !$0.focused && $0.target == nil })
    #expect(programs.map(\.status) == [.quiet, .error, .working, .waiting, .waiting, .quiet, .quiet])
    #expect(rows[0].target?.pane == PaneID(number: 0))
    #expect(rows[8].target?.pane == PaneID(number: 1))
    #expect(Set(rows.map(\.id)).count == rows.count)
    #expect(rows.compactMap(\.target).map(\.pane) == [0, 1, 2, 5, 3, 6].map { PaneID(number: UInt32($0)) })
}

@Test func recordIndentsCountOnlyPresentAncestors() throws {
    let records = ["a/b/c", "a/b", "a", "a/d/e", "a/", "a//b", "/", "/b", "", "e\u{301}", "z", "\u{e9}/child"]
        .map { KoSchema.ProgramRecord.blocked(.init(id: $0)) }
    let snapshot = makeSnapshot([pane(0), pane(1, parent: 0, records: records)], client: 1)
    let rows = renderedRows(snapshot).filter { if case .program = $0.id { true } else { false } }
    #expect(rows.map(\.title) == ["a", "a/b", "a/b/c", "a/d/e", "a/", "a//b", "/", "/b", "e\u{301}", "z", "\u{e9}/child"])
    #expect(rows.map(\.indent) == [1, 2, 3, 2, 2, 3, 1, 1, 1, 1, 1])
}

@Test func programRowsKeepReceivedSiblingOrder() throws {
    let records: [KoSchema.ProgramRecord] = [
        .blocked(.init(id: "a-b")),
        .blocked(.init(id: "a/b")),
        .blocked(.init(id: "a"))
    ]
    let rows = renderedRows(fixture(records: records)).filter { if case .program = $0.id { true } else { false } }
    #expect(rows.map(\.title) == ["a-b", "a", "a/b"])
}

// The core's mark decides an outcome's status; seen records read their done and error as idle.
@Test func theSeenMarkQuietsTheOutcomeAndTheFinishedRecords() throws {
    let records: [KoSchema.ProgramRecord] = [
        .done(.init(id: "done")), .error(.init(id: "error")),
        .working(.init(id: "working")), .blocked(.init(id: "blocked"))
    ]
    let snapshot: Snapshot = makeSnapshot([pane(0, lifecycle: agent(idle(outcome(7, .failure))), records: records, serial: 7, mark: .failed),
                                                        pane(5, lifecycle: terminal(exited(1)), mark: .failed)])
    func statuses(_ snapshot: Snapshot) -> [SidebarRow.Status] { renderedRows(snapshot, expanded: snapshot.sidebarRowIDs).map(\.status) }
    #expect(statuses(snapshot) == [.error, .done, .error, .working, .waiting, .error])
    let seen = markedSeen(snapshot)
    #expect(statuses(seen) == [.quiet, .quiet, .quiet, .working, .waiting, .quiet])
    let tabs = sidebarWindows(seen, projection: PaneProjection(seen), session: SessionID(number: 0), surviving: [WindowID(number: 0), WindowID(number: 5)]).statuses
    #expect(tabs[WindowID(number: 0)] == .quiet && tabs[WindowID(number: 5)] == .quiet)
}

@Test func contentChangesAndServerIdentity() throws {
    let records: [KoSchema.ProgramRecord] = [.done(.init(id: "done")), .error(.init(id: "error"))]
    let base = fixture(records: records)
    #expect(base != fixture(records: records, serial: 8))
    var changed = records
    changed[0] = .done(.init(id: "done", title: "New title"))
    let edited = fixture(records: changed)
    #expect(base != edited)
    let before = renderedRows(base, expanded: base.sidebarRowIDs), after = renderedRows(edited, expanded: edited.sidebarRowIDs)
    #expect(before.map(\.id) == after.map(\.id))
    #expect(zip(before, after).filter { $0 != $1 }.count == 1)
    #expect(makeSnapshot([pane(0)]) != makeSnapshot([pane(0)], instance: "1/1780000000"))
}

@Test func everyPaneRowShowsItsRuntime() {
    func mark(_ name: String, routed: Bool = false, state: KoSchema.LinkState = .up) -> RuntimeMark {
        RuntimeMark.known(.init(kind: .ssh, name: name, source: .config, state: state), routed: routed)
    }
    func item(_ id: Int, _ runtime: RuntimeMark?) -> Node {
        guard case .item(var item, _) = pane(id, title: "pane-\(id)") else { preconditionFailure() }
        item.runtime = runtime
        return .item(item, WindowID(number: UInt32(id)))
    }
    let tree = [item(0, mark("buildbox")), item(1, mark("buildbox", routed: true)),
                item(2, mark("py311")), item(3, mark("py311")), item(4, nil), item(5, mark("buildbox")), item(6, nil),
                item(7, mark("buildbox", state: .starting))]
    let rows = renderedRows(makeSnapshot(tree, client: 5)).filter { $0.target != nil }
    #expect(rows.map { $0.target?.pane.number } == Array(0...7))
    #expect(rows.map { $0.runtime?.name } == ["buildbox", "buildbox", "py311", "py311", nil, "buildbox", nil, "buildbox"])
    #expect(rows.last?.runtime?.state == .starting)
}

private func recordRows(_ records: [KoSchema.ProgramRecord], client: Int, lifecycle: Lifecycle = koaAgent(), shown: ShownRecord = .root) -> [SidebarRow] {
    sidebarRows(makeSnapshot([pane(0, lifecycle: lifecycle, records: records)], client: client), expanded: client == 0 ? [rootID] : [], shown: [.init(number: 0): shown]).filter { $0.target != nil || programs([$0]) != [] }
}

@Test func recordsWithASelectionOnAnOpenInboxAreClickTargets() {
    let records: [KoSchema.ProgramRecord] = [.working(.init(id: "a", selection: .selected)), .idle(.init(id: "b", selection: .offered)), .done(.init(id: "c"))]
    let rows = recordRows(records, client: 0)
    #expect(rows.map { $0.clickTarget != nil } == [true, true, true, false])
    #expect(rows.map(\.pick) == [nil, .init(pane: rows[0].target!, record: "a"), .init(pane: rows[0].target!, record: "b"), nil])
}

@Test func thePaneRowOfAShownRecordOnAnOpenInboxCarriesTheRootPick() {
    let shown: [KoSchema.ProgramRecord] = [.working(.init(id: "a", selection: .selected)), .idle(.init(id: "b", selection: .offered))]
    let own = recordRows(shown, client: 0, shown: .record("a"))
    #expect(own[0].recordActivation == .root)
    #expect(own[0].pick == nil)
    let other = sidebarRows(makeSnapshot([pane(0, lifecycle: koaAgent(), records: shown), pane(1)], client: 1), shown: [.init(number: 0): .record("a")]).filter { $0.target != nil }
    #expect(other[0].recordActivation == .root)
    #expect(recordRows([.idle(.init(id: "b", selection: .offered))], client: 0)[0].recordActivation == nil)
    #expect(recordRows(shown, client: 0, lifecycle: agent(), shown: .record("a"))[0].recordActivation == nil)
}

@Test func onlyACloseableRecordOnAnOpenInboxOffersAClose() {
    let records: [KoSchema.ProgramRecord] = [.working(.init(closeable: true, id: "a", selection: .offered)), .idle(.init(closeable: true, id: "c")), .done(.init(id: "d", selection: .offered))]
    let rows = recordRows(records, client: 0)
    #expect(rows.map { $0.closing?.record } == [nil, "a", "c", nil])
    #expect(rows.map { $0.pick?.record } == [nil, "a", nil, "d"])
    #expect(rows[1].closing?.actions == [.select, .close])
    #expect(rows[2].clickTarget == nil)
    #expect(recordRows(records, client: 0, lifecycle: agent()).map { $0.closing == nil } == [true, true, true, true])
}

@Test func aSelectionOnAClosedInboxMarksButIsNoClickTarget() {
    let rows = recordRows([.working(.init(id: "a", selection: .selected)), .idle(.init(id: "b", selection: .offered))], client: 0, lifecycle: agent(), shown: .record("a"))
    #expect(rows.map { $0.clickTarget != nil } == [true, false, false])
    #expect(rows.map(\.focused) == [false, true, false])
}

@Test func theMarkMovesToTheSelectedRecordOnlyWhileThePaneIsFocused() {
    let selected: [KoSchema.ProgramRecord] = [.working(.init(id: "a")), .idle(.init(id: "b", selection: .selected))]
    #expect(recordRows(selected, client: 0, shown: .record("b")).map(\.focused) == [false, false, true])
    #expect(recordRows(selected, client: away, shown: .record("b")).map(\.focused) == [false])
    #expect(recordRows([.working(.init(id: "a")), .idle(.init(id: "b", selection: .offered))], client: 0).map(\.focused) == [true, false, false])
}

@Test func focusedPaneTintsItsVisibleRecordBlockAtEveryDepth() {
    let branch = SidebarRow.ID.program(.init(number: 0), .init(number: 0), Data("a".utf8))
    for selected in [false, true] {
        let records: [KoSchema.ProgramRecord] = [
            .working(.init(id: "a")),
            .idle(.init(id: "a/b", selection: selected ? .selected : .offered)),
            .idle(.init(id: "c")),
        ]
        let snapshot = makeSnapshot([
            group(0, [pane(0, window: 0, lifecycle: koaAgent(), records: records), pane(1, window: 0)]),
            pane(2, parent: 0),
        ])
        let shown: [PaneID: ShownRecord] = selected ? [snapshot.client.pane: .record("a/b")] : [:]
        let rows = sidebarRows(snapshot, expanded: [rootID, branch], shown: shown)
        #expect(rows.filter { if case .program = $0.id { true } else { false } }.map(\.title) == ["a", "a/b", "c"])
        #expect(rows.map(\.focus) == (selected
            ? [.within, .within, .selected, .within, .none, .none]
            : [.selected, .within, .within, .within, .none, .none]))
        #expect(sidebarRows(snapshot, shown: shown).map(\.focus) == (selected
            ? [.within, .within, .selected, .none, .none]
            : [.selected, .none, .none]))
    }
}
