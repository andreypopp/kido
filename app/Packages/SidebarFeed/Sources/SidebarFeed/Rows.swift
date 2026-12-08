import Foundation
import KoModel

public struct SidebarScope: Equatable, Sendable {
    public let session: SessionID
    public enum Presentation: Equatable, Sendable {
        case selected(window: WindowID, pane: Snapshot.Position?)
        case unselected
    }
    fileprivate let presentation: Presentation
    let windows: [WindowID]
    var window: WindowID? {
        if case .selected(let window, _) = presentation { window } else { nil }
    }
    public init(session: SessionID, presentation: Presentation, windows: [WindowID]) {
        self.session = session
        self.presentation = presentation
        self.windows = windows
    }
}

extension Snapshot {
    public var sidebarRowIDs: Set<SidebarRow.ID> {
        Set(sessions.flatMap { session in session.nodes.flatMap(\.items).flatMap { item in
            [SidebarRow.ID.pane(session.id, item.id)] + (item.pane.status?.programStatus.records ?? []).filter { !$0.id.isEmpty }.map {
                SidebarRow.ID.program(session.id, item.id, Data($0.id.utf8))
            }
        } })
    }
}

public struct SidebarRow: Equatable, Sendable {
    public enum ID: Hashable, Sendable {
        case pane(SessionID, PaneID), program(SessionID, PaneID, Data)
        public var session: SessionID {
            switch self { case .pane(let s, _), .program(let s, _, _): s }
        }
    }
    public enum Status: Comparable, Sendable {
        case error, waiting, running, done, quiet, endedFailed, endedClean
        var folded: Self {
            switch self {
            case .error, .endedFailed: .error
            case .waiting: .waiting
            case .running: .running
            case .done, .quiet, .endedClean: .quiet
            }
        }
        func mergingTabStatus(_ other: Self) -> Self { min(self, other) }
    }
    public struct HiddenChild: Equatable, Sendable {
        public let status: Status
        public init(status: Status) { self.status = status }
    }
    public enum SecondLine: Equatable, Sendable {
        case none
        case activity(String)
        case record(msg: String?)
    }
    public struct Pick: Equatable, Sendable {
        struct Actions: OptionSet, Sendable {
            let rawValue: Int
            static let select = Actions(rawValue: 1)
            static let close = Actions(rawValue: 2)
        }
        public let pane: Snapshot.Position
        public let record: String
        let actions: Actions
        init(pane: Snapshot.Position, record: String, actions: Actions = .select) {
            self.pane = pane
            self.record = record
            self.actions = actions
        }
    }
    public enum Showing: Equatable, Sendable {
        case pane, record
    }
    public enum Kind: Equatable, Sendable {
        case pane(Snapshot.Position, Showing), program(Pick?)
    }
    public enum Disclosure: Equatable, Sendable {
        case none
        case branch(expanded: Bool, hidden: [HiddenChild])
    }
    public var disclosure: Disclosure = .none
    public var expandable: Bool { if case .branch = disclosure { true } else { false } }
    public let id: ID
    public internal(set) var kind: Kind
    public let indent: Int
    public let title: String
    public fileprivate(set) var second: SecondLine
    // The runtime after the title; a nested row omits the one of the pane row above it.
    public var runtime: RuntimeMark?
    public let status: Status
    public var indicatorDescription = ""
    public let focused: Bool
    public enum Block: Equatable, Sendable { case single, first, middle, last }
    public var block: Block?
    public var quietShell = false
    public enum Symbol: Equatable, Sendable { case none, terminal, agent }
    public let symbol: Symbol
    public enum Placement: Equatable, Sendable { case first(number: Int), following }
    public internal(set) var placement: Placement = .following
    public var root: WindowID
    public var started: Int?
    public var secondText: String {
        let text: String
        switch second {
        case .none: text = ""
        case .activity(let activity): text = activity
        case .record(let msg):
            if let msg, !msg.isEmpty { text = msg }
            else {
                text = switch status {
                case .running: "working"
                case .waiting: "needs your input"
                case .error, .endedFailed: "error"
                case .done, .endedClean: "done"
                case .quiet: "idle"
                }
            }
        }
        return text.split(whereSeparator: \.isNewline).joined(separator: " ")
    }
    public var hidden: [HiddenChild] {
        switch disclosure { case .none: []; case .branch(_, let hidden): hidden }
    }
    public var topLevel: Snapshot.Position? { indent == 0 ? target : nil }
    public var target: Snapshot.Position? {
        if case .pane(let target, _) = kind { return target }; return nil
    }
    public var pick: Pick? { if case .program(let pick?) = kind, pick.actions.contains(.select) { pick } else { nil } }
    public var closing: Pick? { if case .program(let pick?) = kind, pick.actions.contains(.close) { pick } else { nil } }
    public var rootPick: Pick? { if case .pane(let target, .record) = kind { Pick(pane: target, record: "") } else { nil } }
    public var clickTarget: Snapshot.Position? { target ?? pick?.pane }
}

fileprivate extension KoSchema.Shell {
    var commandTitle: String? {
        guard report == nil, case .running(let running) = phase, !running.fullscreen,
              case .command(let command) = running.origin, !command.command.isEmpty else { return nil }
        return command.command
    }
}

extension KoSchema.ProgramRecord {
    fileprivate var id: String {
        switch self {
        case .idle(let r): r.id
        case .working(let r): r.id
        case .done(let r): r.id
        case .blocked(let r): r.id
        case .error(let r): r.id
        }
    }
    fileprivate var promptable: Bool {
        switch self {
        case .idle(let r): r.promptable == true
        case .working(let r): r.promptable == true
        case .done(let r): r.promptable == true
        case .blocked(let r): r.promptable == true
        case .error(let r): r.promptable == true
        }
    }
    fileprivate var selection: KoSchema.RecordSelection? {
        switch self {
        case .idle(let r): r.selection
        case .working(let r): r.selection
        case .done(let r): r.selection
        case .blocked(let r): r.selection
        case .error(let r): r.selection
        }
    }
    fileprivate var closeable: Bool {
        switch self {
        case .idle(let r): r.closeable == true
        case .working(let r): r.closeable == true
        case .done(let r): r.closeable == true
        case .blocked(let r): r.closeable == true
        case .error(let r): r.closeable == true
        }
    }
}

extension KoSchema.PaneJson {
    public var rootCloseable: Bool {
        status?.programStatus.records.first { $0.id.isEmpty }?.closeable == true
    }
}

extension Item {
    fileprivate var isKoa: Bool {
        if case .live(let kind) = lifecycle, case .koaAgent = kind.local { return true }
        return false
    }
    public var acceptsRootClose: Bool { pane.rootCloseable && pane.inbox == true }
    var symbol: SidebarRow.Symbol {
        if isAgent { return .agent }
        if case .live(let kind) = lifecycle, case .program = kind.local { return .none }
        return .terminal
    }
    var isAgent: Bool { agent != nil }
    var isMessageable: Bool {
        if case .live(let kind) = lifecycle, case .koaAgent = kind.local { pane.inbox == true } else { false }
    }
    var agent: KoSchema.Agent? {
        guard case .live(let kind) = lifecycle else { return nil }
        if case .ssh(let ssh) = kind, case .agent(let agent) = ssh.pane { return agent.status }
        switch kind.local {
        case .someAgent(let agent): return agent.status
        case .koaAgent(let agent): return agent.status
        default: return nil
        }
    }

    var shell: KoSchema.Shell? {
        guard case .live(let kind) = lifecycle else { return nil }
        if case .ssh(let ssh) = kind, case .terminal(let terminal) = ssh.pane { return terminal.status }
        if case .terminal(let status) = kind.local { return status }
        return nil
    }

    var label: String {
        guard pane.fixedTitle == nil, case .live(let kind) = lifecycle else { return pane.label }
        if case .ssh(let ssh) = kind, case .terminal(let terminal) = ssh.pane {
            if terminal.interactive, let command = terminal.status.commandTitle {
                return "ssh \(ssh.destination): \(command)"
            }
            return "ssh \(ssh.destination)"
        }
        if case .terminal(let status) = kind.local, let command = status.commandTitle { return command }
        return pane.label
    }

    var departure: (status: SidebarRow.Status, caption: String)? {
        let cause: KoSchema.Cause? = switch lifecycle {
        case .ended(let cause), .lingering(let cause): cause
        default: nil
        }
        guard let cause else { return nil }
        return switch cause {
        case .exited(let exited) where exited.code == 0: (.done, "")
        case .exited(let exited): (.error, "exited with code \(exited.code)")
        case .signaled(let signaled): (.error, "killed by signal \(signaled.signal)")
        case .failed: (.error, "failed to start")
        }
    }

    var second: SidebarRow.SecondLine {
        let shown: String = switch lifecycle {
        case .live(let kind):
            if case .program = kind.local { caption }
            else if agent != nil { caption }
            else if pane.fixedTitle != nil { pane.foreground?.name ?? "" }
            else { "" }
        case .ended: caption
        case .lingering: ""
        }
        return shown.isEmpty ? .none : .activity(shown)
    }

    var caption: String {
        if case .ended = lifecycle, let departure { return departure.caption }
        let programReport: KoSchema.Agent? = if case .live(let kind) = lifecycle, case .program(let program) = kind.local { program.report } else { nil }
        guard let report = agent ?? shell?.report ?? programReport else { return "" }
        let progress: Int? = switch report.state {
        case .running(let running): running.progress
        case .waiting(let waiting): waiting.progress
        case .idle: nil
        }
        return [report.msg ?? "", progress.map { "\($0)%" } ?? ""].filter { !$0.isEmpty }.joined(separator: " ")
    }

    // The last command of a plain shell, which neither an agent nor a report covers.
    var lastCommand: KoSchema.CommandExit? {
        guard agent == nil, let shell, shell.report == nil else { return nil }
        switch shell.phase {
        case .idle(let idle): return idle.last
        case .pending(let pending): return pending.last
        case .unknown, .running: return nil
        }
    }

    var quietShell: Bool {
        guard case .live(let kind) = lifecycle, case .terminal(let shell) = kind.local else { return false }
        switch shell.phase {
        case .idle, .pending: return [.quiet, .done, .error].contains(indicator.status)
        case .unknown, .running: return false
        }
    }

    var closesQuietly: Bool {
        if pane.closeConfirm == .never { return true }
        guard case .live(let kind) = lifecycle, case .idle = shell?.phase,
              [.quiet, .done, .error].contains(indicator.status) else { return false }
        if case .terminal = kind.local { return true }
        if case .ssh(let ssh) = kind, case .terminal(let terminal) = ssh.pane { return terminal.interactive }
        return false
    }

    public var rowTitle: String {
        if quietShell && pane.fixedTitle == nil { return "Terminal" }
        return isMessageable && !label.hasPrefix("@") ? "@" + label : label
    }

    public var indicator: (status: SidebarRow.Status, description: String) {
        if let departure {
            if case .ended = lifecycle, departure.status == .done { return (.done, "gone, completed") }
            let status: SidebarRow.Status = if case .lingering = lifecycle {
                departure.status == .done ? .endedClean : .endedFailed
            } else { departure.status }
            return (status, departure.status == .done ? "gone, exited" : "gone, \(departure.caption)")
        }
        switch pane.mark {
        case .running: return (.running, "running")
        case .waiting: return (.waiting, "waiting")
        case .done: return (.done, "done")
        case .failed: return (.error, "failed")
        case .none_: return (.quiet, "idle")
        }
    }
}

private func orderedRecords(_ records: [KoSchema.ProgramRecord]) -> [KoSchema.ProgramRecord] {
    records.filter { !$0.id.isEmpty }.sorted { a, b in
        let left = a.id.split(separator: "/", omittingEmptySubsequences: false)
        let right = b.id.split(separator: "/", omittingEmptySubsequences: false)
        for (a, b) in zip(left, right) {
            if !a.utf8.elementsEqual(b.utf8) { return a.utf8.lexicographicallyPrecedes(b.utf8) }
        }
        return left.count < right.count
    }
}

private func selectedRecord(_ records: [KoSchema.ProgramRecord]) -> String? {
    orderedRecords(records).first { $0.selection == .selected }?.id
}

public struct PendingRecordPick: Equatable, Sendable {
    public let pick: SidebarRow.Pick
    private let before: String?
    private let serverInstance: ServerInstance?

    public init(pick: SidebarRow.Pick, snapshot: Snapshot?) {
        self.pick = pick
        serverInstance = snapshot?.serverInstance
        before = selectedRecord(Self.item(for: pick, in: snapshot)?.pane.status?.programStatus.records ?? [])
    }

    private static func item(for pick: SidebarRow.Pick, in snapshot: Snapshot?) -> Item? {
        snapshot?.sessions.first { $0.id == pick.pane.session }?.nodes.flatMap(\.items).first { $0.id == pick.pane.pane }
    }

    public func isLive(in snapshot: Snapshot?) -> Bool {
        guard let snapshot, snapshot.serverInstance == serverInstance,
              let item = Self.item(for: pick, in: snapshot) else { return false }
        let records = item.pane.status?.programStatus.records ?? []
        guard pick.record.isEmpty || records.contains(where: { $0.id == pick.record }) else { return false }
        let selected = selectedRecord(records)
        return selected != (pick.record.isEmpty ? nil : pick.record) && selected == before
    }
}

public func sidebarRows(_ snapshot: Snapshot?, scope: SidebarScope?, expanded: Set<SidebarRow.ID>, pending: PendingRecordPick? = nil) -> [SidebarRow] {
    guard let snapshot, let scope, let session = snapshot.tiledSessions.first(where: { $0.id == scope.session }) else { return [] }
    typealias Branch = (row: SidebarRow, following: [SidebarRow], forced: Bool, summary: SidebarRow.Status)
    func finish(_ raw: SidebarRow, children: [Branch]) -> Branch {
        var row = raw
        let open = expanded.contains(row.id)
        let hidden: [SidebarRow.HiddenChild] = open ? [] : children.filter { !$0.forced }.enumerated().sorted {
            ($0.element.summary, $0.offset) < ($1.element.summary, $1.offset)
        }.map { .init(status: $0.element.summary) }
        row.disclosure = children.isEmpty ? .none : .branch(expanded: open, hidden: hidden)
        let following = children.filter { open || $0.forced }.flatMap { [$0.row] + $0.following }
        let summary = children.reduce(row.status.folded) { min($0, $1.summary) }
        let marked: Bool = if case .program = row.id { row.focused } else { false }
        return (row, following, row.status == .waiting || marked || children.contains { $0.forced }, summary)
    }
    func windows(_ node: Node, session: SessionID) -> [Branch] {
        let root = node.window
        return node.items.map { item -> Branch in
            let (status, description) = item.indicator
            let target = Snapshot.Position(session: session, window: item.window, pane: item.id)
            let isClient: Bool
            switch scope.presentation {
            case .selected(_, let pane): isClient = target == pane
            case .unselected: isClient = false
            }
            let records = orderedRecords(item.pane.status?.programStatus.records ?? [])
            let shownRecord: String? = if isClient, let pending, pending.pick.pane == target, pending.isLive(in: snapshot) {
                pending.pick.record.isEmpty ? nil : pending.pick.record
            } else {
                selectedRecord(records)
            }
            let markedRecord = isClient ? shownRecord : nil
            let row = SidebarRow(id: .pane(session, item.id), kind: .pane(target, shownRecord != nil && item.pane.inbox == true ? .record : .pane), indent: 0,
                                 title: item.rowTitle, second: item.second,
                                 runtime: item.runtime,
                                 status: status, indicatorDescription: description, focused: isClient && markedRecord == nil,
                                 quietShell: item.quietShell, symbol: item.symbol, root: root,
                                 started: { if case .live = item.lifecycle, item.pane.parent != nil { item.pane.started } else { nil } }())
            let recordIDs = Set(records.map { Data($0.id.utf8) })
            var byParent: [Data?: [KoSchema.ProgramRecord]] = [:]
            for record in records {
                var prefix = Data(record.id.utf8)
                var parent: Data?
                while let slash = prefix.lastIndex(of: UInt8(ascii: "/")) {
                    prefix = prefix.prefix(upTo: slash)
                    if recordIDs.contains(prefix) { parent = prefix; break }
                }
                byParent[parent, default: []].append(record)
            }
            func offered(_ record: KoSchema.ProgramRecord, on pane: Snapshot.Position) -> SidebarRow.Pick? {
                var actions: SidebarRow.Pick.Actions = []
                if record.selection != nil { actions.insert(.select) }
                if record.closeable { actions.insert(.close) }
                return actions.isEmpty ? nil : .init(pane: pane, record: record.id, actions: actions)
            }
            func recordRows(_ parent: Data?, depth: Int) -> [Branch] {
                (byParent[parent] ?? []).map { record in
                    let (status, description, title, msg, started): (SidebarRow.Status, String, String?, String?, Int?) = switch record {
                    case .working(let r): (.running, "working", r.title, r.msg, r.started)
                    case .blocked(let r): (.waiting, "blocked", r.title, r.msg, r.started)
                    case .done(let r): (.done, "done", r.title, r.msg, nil)
                    case .error(let r): (.error, "error", r.title, r.msg, nil)
                    case .idle(let r): (.quiet, "idle", r.title, r.msg, nil)
                    }
                    let id = Data(record.id.utf8)
                    let row = SidebarRow(id: .program(session, item.id, id), kind: .program(item.pane.inbox == true ? offered(record, on: target) : nil), indent: depth,
                                         title: title.flatMap { $0.isEmpty ? nil : $0 } ?? record.id,
                                         second: .record(msg: msg), status: [.done, .error].contains(status) && item.pane.recordsSeen ? .quiet : status,
                                         indicatorDescription: description, focused: record.id == markedRecord,
                                         symbol: (item.isKoa ? record.promptable : item.isAgent) ? .agent : item.symbol == .none ? .none : .terminal, root: root, started: started)
                    let children = recordRows(id, depth: depth + 1)
                    return finish(row, children: children)
                }
            }
            return finish(row, children: recordRows(nil, depth: 1))
        }
    }
    let nodes = Dictionary(uniqueKeysWithValues: session.nodes.map { ($0.window, $0) })
    var rows: [SidebarRow] = []
    for (number, window) in scope.windows.enumerated() {
        guard let node = nodes[window] else { continue }
        var block = windows(node, session: session.id).flatMap { [$0.row] + $0.following }
        guard !block.isEmpty else { continue }
        block[0].placement = .first(number: number + 1)
        if window == scope.window {
            for index in block.indices {
                block[index].block = block.count == 1 ? .single : index == 0 ? .first : index == block.count - 1 ? .last : .middle
            }
        }
        rows.append(contentsOf: block)
    }
    return rows
}

public func sidebarSessionSummary(_ snapshot: Snapshot, session: SessionID) -> [SidebarRow.HiddenChild] {
    guard let session = snapshot.tiledSessions.first(where: { $0.id == session }) else { return [] }
    return session.nodes.flatMap(\.items).enumerated().map { index, item in
        (index, item.indicator.0.folded)
    }.sorted { ($0.1, $0.0) < ($1.1, $1.0) }.map { .init(status: $0.1) }
}

public func visibleSidebarRow(for pane: PaneID, in rows: [SidebarRow], projection: PaneProjection) -> Int? {
    guard projection.items[pane]?.item.placement != .floating else { return nil }
    return rows.firstIndex { $0.target?.pane == pane }
}

public func visibleSidebarRow(replacing id: SidebarRow.ID, in rows: [SidebarRow], projection: PaneProjection) -> Int? {
    switch id {
    case .pane(_, let pane): return visibleSidebarRow(for: pane, in: rows, projection: projection)
    case .program(_, let pane, let record):
        var prefix = record
        while let slash = prefix.lastIndex(of: UInt8(ascii: "/")) {
            prefix = prefix.prefix(upTo: slash)
            if let index = rows.firstIndex(where: { $0.id == .program(id.session, pane, prefix) }) { return index }
        }
        return visibleSidebarRow(for: pane, in: rows, projection: projection)
    }
}

public func sidebarElapsed(started: Int, now: Int) -> String {
    let s = max(0, now - started) / 1_000_000_000
    return s < 60 ? "\(s)s" : s < 3600 ? String(format: "%dm%02ds", s / 60, s % 60)
        : String(format: "%dh%02dm", s / 3600, (s / 60) % 60)
}

public struct SidebarCaptions {
    private struct Caption {
        var shown: SidebarRow.SecondLine
        var pending: (text: SidebarRow.SecondLine, deadline: TimeInterval)?
    }
    private var captions: [SidebarRow.ID: Caption] = [:]
    public init() {}
    public var deadline: TimeInterval? { captions.values.compactMap { $0.pending?.deadline }.min() }

    public mutating func apply(_ rows: [SidebarRow], now: TimeInterval, delay: TimeInterval) -> [SidebarRow] {
        let present = Set(rows.map(\.id))
        captions = captions.filter { present.contains($0.key) }
        let updated = rows.map { raw in
            var caption = captions[raw.id] ?? Caption(shown: raw.second)
            if raw.second == caption.shown { caption.pending = nil }
            else {
                if caption.pending?.text != raw.second { caption.pending = (raw.second, now + delay) }
                if let pending = caption.pending, now >= pending.deadline {
                    caption.shown = pending.text
                    caption.pending = nil
                }
            }
            captions[raw.id] = caption
            var row = raw
            row.second = caption.shown
            return row
        }
        return updated
    }
}
