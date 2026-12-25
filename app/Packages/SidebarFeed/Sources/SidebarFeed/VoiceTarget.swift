import KoModel

/// What a page's app said about the view that the user sees.
public struct VoicePage: Equatable, Sendable {
    public enum Answer: Equatable, Sendable {
        /// It serves no voice: its pane is what it is without the page.
        case absent
        case app(App)
    }
    public enum App: Equatable, Sendable { case asking, unknown, known(String) }

    let shown: ShownRecord?
    let answer: Answer

    public init(shown: ShownRecord?, answer: Answer) { (self.shown, self.answer) = (shown, answer) }
}

/// What the user of a voice chat looks at, and what takes the user's words.
public enum VoiceTarget: Equatable, Sendable {
    case noPane
    /// A session of another server. It has no data, so nothing of it can reach the model.
    case remote
    case pane(Pane, Taker)

    public enum Taker: Equatable, Sendable {
        case nobody
        case agent(KoSchema.AgentState)
        case app(VoicePage.App, isAgent: Bool)
    }

    public struct Pane: Equatable, Sendable {
        /// The row's title, when `title` is the record that its page shows.
        public let row: String?
        public let title: String
        public let program: String
        let window: String
        let server: String
        let directory: String
        let status: String
    }

    public init(_ item: Item, window: String, server: String, page: VoicePage? = nil) {
        let agent = item.namedAgent
        let record: String? = page?.shown.flatMap { shown in
            if let published = item.pane.status?.programStatus.records.first(where: { $0.id == shown.id }) { return shown == .root ? nil : published.title }
            if case .supplied(let supplied) = shown { return supplied.record.title }
            return nil
        }
        // A terminal's title can be its command line, which can hold a secret.
        let (row, title) = switch item.pane.surface {
        case .terminal where agent == nil: (String?.none, item.pane.fixedTitle ?? "Terminal")
        case .terminal, .page: record.map { (item.rowTitle, $0) } ?? (nil, item.rowTitle)
        }
        // ko names a window after the first word of its command, which can be `TOKEN=secret`.
        let window = window.contains("=") ? "unnamed" : window
        let taker: Taker = switch (page?.answer, agent) {
        case (.app(let app)?, _): .app(app, isAgent: agent != nil)
        case (.absent?, let agent?), (nil, let agent?): .agent(agent.status.state)
        case (.absent?, nil), (nil, nil): .nobody
        }
        let program = agent?.name ?? item.pane.foreground?.name ?? (page == nil ? "unknown" : "a page")
        // With the fixed text and `appTextLimit` they stay within GPT-Live's append.
        self = .pane(Pane(row: row.map { Self.cut($0, 56) }, title: Self.cut(title, 56), program: Self.cut(program, 20), window: Self.cut(window, 56),
                          server: Self.cut(server, 48), directory: item.pane.cwd, status: item.indicator.description), taker)
    }

    /// How the model names it.
    public var label: String {
        switch self {
        case .noPane: "no pane"
        case .remote, .pane(_, .nobody): "a pane that takes no requests"
        case .pane(let pane, .agent), .pane(let pane, .app(_, isAgent: true)): "\(pane.program) · \(pane.title)"
        case .pane(let pane, .app(_, isAgent: false)): pane.title
        }
    }

    /// Nil while the app has not said it.
    public var context: String? {
        let (pane, taker): (Pane, Taker)
        switch self {
        case .noPane: return "No pane has the focus, so nothing takes requests."
        case .remote: return "The user looks at a session that voice chat does not cover, so nothing takes requests."
        case .pane(let shown, let takes): (pane, taker) = (shown, takes)
        }
        let first = "Pane \"\(pane.title)\", window \"\(pane.window)\", server \(pane.server). App: \(pane.program).\n"
        let agent = "This is a coding agent. It takes requests: it gets the user's own words as its prompt, works in the user's files and runs commands."
        let place = "\nDirectory: \(pane.directory). Status: \(pane.status)."
        switch taker {
        case .nobody: return first + "This pane takes no requests." + place
        case .agent: return first + agent + place
        case .app(let app, let isAgent):
            let head = first + (isAgent ? agent : "This app takes requests: it gets the user's own words.")
            return switch app {
            case .asking: nil
            case .unknown: head
            case .known(let text): head + "\n" + Self.cut(text, Self.appTextLimit)
            }
        }
    }

    private static let appTextLimit = 800

    private static func cut(_ text: String, _ limit: Int) -> String {
        guard text.utf8.count > limit else { return text }
        var bytes = "…".utf8.count
        return text.prefix { bytes += $0.utf8.count; return bytes <= limit } + "…"
    }
}

extension Item {
    public var page: (path: String, serving: Bool)? {
        switch pane.surface {
        case .page(let page): (page.page.path, page.serving)
        case .terminal(let terminal): terminal.webview.flatMap { view in view.page.map { ($0.path, view.serving) } }
        }
    }
}

/// The wait for an agent that got a prompt.
public enum VoiceWait: Equatable, Sendable {
    /// The state before the prompt.
    case starting(KoSchema.AgentState)
    case working

    public enum Outcome: Equatable, Sendable { case finished, failed, waits, gone }

    /// Nil when no agent is there.
    public init?(_ item: Item?) {
        guard let state = item?.agent?.state else { return nil }
        if case .running = state { self = .working } else { self = .starting(state) }
    }

    /// Nil while the agent has not settled.
    public mutating func outcome(_ item: Item?) -> Outcome? {
        guard let state = item?.agent?.state else { return .gone }
        switch (self, state) {
        case (_, .running):
            self = .working
            return nil
        case (.starting(let before), _) where before == state: return nil
        case (.starting, .idle(let idle)) where idle.outcome == nil: return nil
        case (_, .waiting): return .waits
        case (_, .idle(let idle)): return idle.outcome?.result == .failure ? .failed : .finished
        }
    }
}
