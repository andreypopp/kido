import KoModel
@testable import SidebarFeed
import Testing

private func target(_ node: Node) -> VoiceTarget { VoiceTarget(node.items[0], window: "main", server: "Local") }

@Test func anAgentPaneTakesRequests() {
    let claude = target(pane(1, title: "fix parser", cwd: "/work", lifecycle: agent(working())))
    #expect(claude.label == "claude-code · fix parser")
    #expect(claude.context == """
        Pane "fix parser", window "main", server Local. App: claude-code.
        This is a coding agent. It takes requests: it gets the user's own words as its prompt, works in the user's files and runs commands.
        Directory: /work. Status: idle.
        """)
    guard case .pane(_, .agent(.running)) = claude else { Issue.record("\(claude)"); return }
    #expect(target(pane(1, title: "Worker", lifecycle: koaAgent())).label == "koa · @Worker")
    guard case .pane(_, .agent) = target(pane(1, lifecycle: remote(.agent(.init(name: "pi", status: report(idle())))))) else { Issue.record("an agent over ssh"); return }
}

@Test func everythingElseTakesNone() {
    for node in [pane(1), pane(1, lifecycle: .ended(.exited(.init(code: 0)))), pane(1, lifecycle: .live(.host(.init(pane: .program(.init())))))] {
        let target = target(node)
        guard case .pane(_, .nobody) = target else { Issue.record("\(target)"); continue }
        #expect(target.label == "a pane that takes no requests" && target.context?.contains("This pane takes no requests.") == true)
    }
}

@Test func aRemoteSessionHasNoName() {
    #expect(VoiceTarget.remote.label == "a pane that takes no requests")
    #expect(VoiceTarget.remote.context == "The user looks at a session that voice chat does not cover, so nothing takes requests.")
}

@Test func aRunningCommandLineStaysPrivate() {
    let shell = target(pane(1, title: "mysql -psecret", lifecycle: terminal(running("mysql -psecret"))))
    #expect(shell.context?.contains("secret") == false && shell.context?.contains("Pane \"Terminal\"") == true)
    let named = VoiceTarget(pane(1, lifecycle: agent()).items[0], window: "TOKEN=secret", server: "Local")
    #expect(named.context?.contains("secret") == false && named.context?.contains("window \"unnamed\"") == true)
}

@Test func aPageThatServesVoiceSpeaksForItsPane() throws {
    let record = KoSchema.ProgramRecord.idle(.init(id: "agents/a", title: "review"))
    let koa = pane(1, title: "Worker", cwd: "/work", lifecycle: koaAgent(), records: [record]).items[0]
    func target(_ shown: ShownRecord?, _ answer: VoicePage.Answer, _ item: Item) -> VoiceTarget {
        VoiceTarget(item, window: "main", server: "Local", page: .init(shown: shown, answer: answer))
    }
    #expect(target(nil, .app(.asking), koa).context == nil)
    #expect(target(.record("agents/a"), .app(.known("Subagent.")), koa).label == "koa · review")
    #expect(target(nil, .app(.known("Topic \"Fix\".")), koa).context == """
        Pane "@Worker", window "main", server Local. App: koa.
        This is a coding agent. It takes requests: it gets the user's own words as its prompt, works in the user's files and runs commands.
        Topic "Fix".
        """)
    func names(_ target: VoiceTarget) -> [String?] { if case .pane(let pane, _) = target { [pane.row, pane.title] } else { [] } }
    #expect(names(target(.record("agents/a"), .app(.unknown), koa)) == ["@Worker", "review"])
    #expect(names(target(.root, .app(.unknown), koa)) == [nil, "@Worker"])
    let supplied = try #require(ShownRecord(json: #"{"id":"topic/old","title":"Old topic"}"#))
    #expect(names(target(supplied, .app(.unknown), koa)) == ["@Worker", "Old topic"])
    let shadowed = try #require(ShownRecord(json: #"{"id":"agents/a","title":"Mine"}"#))
    #expect(names(target(shadowed, .app(.unknown), koa)) == ["@Worker", "review"])
    #expect(target(nil, .absent, koa) == VoiceTarget(koa, window: "main", server: "Local"))

    var kodiff = pane(1, title: "kodiff", lifecycle: .live(.host(.init(pane: .program(.init()))))).items[0]
    kodiff.pane.surface = .page(.init(page: .init(path: "/"), serving: true))
    #expect(target(nil, .app(.unknown), kodiff).label == "kodiff")
    #expect(target(nil, .app(.unknown), kodiff).context == """
        Pane "kodiff", window "main", server Local. App: a page.
        This app takes requests: it gets the user's own words.
        """)
    guard case .pane(_, .nobody) = target(nil, .absent, kodiff) else { Issue.record("a page without voice"); return }
}

@Test func theLongestNamesLeaveTheAppItsText() throws {
    let name = String(repeating: "漢я", count: 100)
    let item = pane(1, title: name, lifecycle: agent(name: name)).items[0]
    func target(_ text: String) -> VoiceTarget {
        VoiceTarget(item, window: name, server: name, page: .init(shown: nil, answer: .app(.known(text))))
    }
    let fits = target(String(repeating: "я", count: 398) + "end!")
    let context = try #require(fits.context)
    // VoiceLive puts at most 171 bytes and the label before the context, and cuts at 1400.
    #expect(context.utf8.count + fits.label.utf8.count + 171 <= 1400 && context.hasSuffix("яend!"))
    #expect(try #require(target(String(repeating: "я", count: 401)).context).hasSuffix("я…"))
}

@Test func aScrollIsNoNewLocation() {
    #expect(viewLocation("ko://pane_1/?session=%2Fa%2Bb&topic=t&at=following&view=#x") == "/?session=%2Fa%2Bb&topic=t&view=")
    #expect(viewLocation("/?at=3") == "/" && viewLocation("/") == "/")
}

private func item(_ state: KoSchema.AgentState?) -> Item {
    pane(1, lifecycle: state.map { agent($0) } ?? terminal()).items[0]
}

@Test func aWaitEndsWhenTheAgentHasSettled() throws {
    let states = (before: idle(outcome(1, .success)), success: idle(outcome(2, .success)), failure: idle(outcome(2, .failure)))
    var wait = try #require(VoiceWait(item(states.before)))
    #expect(wait.outcome(item(states.before)) == nil && wait == .starting(states.before))
    #expect(wait.outcome(item(states.success)) == .finished)
    #expect(wait.outcome(item(idle())) == nil)
    #expect(wait.outcome(item(working())) == nil && wait == .working)
    #expect(wait.outcome(item(states.before)) == .finished)
    #expect(wait.outcome(item(states.failure)) == .failed)
    #expect(wait.outcome(item(nil)) == .gone)
    #expect(VoiceWait(item(nil)) == nil && VoiceWait(item(working())) == .working)
}
