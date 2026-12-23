import AppKit
import SidebarFeed
import SnapshotTesting
import VoiceLive
import XCTest
@testable import Kido

private final class CardModel: VoiceModel {
    let events: AsyncStream<VoiceModelEvent>
    let sink: AsyncStream<VoiceModelEvent>.Continuation
    private let starts: Bool
    init(starts: Bool) {
        self.starts = starts
        (events, sink) = AsyncStream.makeStream()
    }
    func start(context: String, history: [Caption]) { if starts { sink.yield(.started(VoiceCode("s"))) } }
    func send(audio: Data) {}
    func deliver(_ text: String, for delegation: String?, aloud: Bool) {}
    func close() { end(.requested) }
    func end(_ end: VoiceModelEnd) {
        sink.yield(.closed(end, text: nil, seconds: nil))
        sink.finish()
    }
}

private struct CardAudio: VoiceAudio {
    func start(input: @escaping @Sendable (Data) -> Void, report: @escaping @Sendable (VoiceAudioEvent) -> Void) async throws(VoiceAudioError) {}
    func play(_ pcm: Data) -> (ahead: Double, latency: Double)? { (0, 0) }
    func drop() -> Double { 0 }
    func stop() {}
}

@MainActor final class VoiceCardTests: VisualTestCase {
    private func focus(_ label: String) -> VoiceSession.Focus {
        .init(id: label, label: label, context: "") { _ in AsyncThrowingStream { _ in } }
    }

    private var models: [CardModel] = []
    private let quiet = [-55.0, -50, -57, -60], sound = [-38.0, -8, -24, -48], flat = [-60.0, -60, -60, -60]

    private func session(_ label: String = "koa · Release checks") async throws -> VoiceSession {
        models = []
        let session = VoiceSession(focus: focus(label), audio: CardAudio(), key: { "k" }) { [self] _ in
            models.append(CardModel(starts: models.isEmpty))
            return models[models.count - 1]
        }
        session.start()
        addTeardownBlock { @MainActor in session.stop() }
        try await wait("the session is live") { session.state == .live }
        try await say(session, .user, "Run the release checks again, and tell me which of them is slow on Linux.", 100)
        try await say(session, .voice, "I ask koa to run them.", 3000)
        return session
    }

    private func say(_ session: VoiceSession, _ speaker: Caption.Speaker, _ text: String, _ start: Int) async throws {
        models[0].sink.yield(.caption(speaker, text, startMs: start, endMs: start + 1000))
        try await wait("the caption is there") { session.captions.last?.text == text }
    }

    func testSpeech() async throws {
        let session = try await session()
        try snapshot(session, "listening")
        session.muted = true
        try snapshot(session, "muted", input: flat)
        session.muted = false
        try snapshot(session, "silenced", silenced: true)
        let long = "The release script stops because the tree check reads the submodule as dirty on Linux, because the check compares the index with the work tree before the tag exists. koa runs all the checks again now, without the slow ones."
        try await say(session, .user, "Why?", 6000)
        try await say(session, .voice, long, 8000)
        try snapshot(session, "voice-speaks", output: sound, speaks: true)
        try await say(session, .user, "Then run only the fast ones.", 20000)
        try snapshot(session, "you-speak", input: sound)
    }

    func testRequests() async throws {
        let session = try await session()
        let requests = [("koa · Release checks", "Run all of them now."),
                        ("koa · @Worker", "Look at the failing sidebar test, find out which of the last commits broke it, and fix it without a change of the snapshots."),
                        ("claude-code · fix parser", "Run the parser tests again."), ("koa · Notes", "Write the notes."),
                        ("koa · Docs", "Check the links."), ("koa · Bench", "Measure the start.")]
        for (index, (label, text)) in requests.enumerated() {
            session.focus = focus(label)
            try await say(session, .user, text, 10000 * (index + 1))
            models[0].sink.yield(.delegate(id: "\(index)"))
            try await wait("the request runs") { session.running.count == index + 1 }
            if index == 2 { try snapshot(session, "three") }
        }
        try snapshot(session, "six")
    }

    func testStates() async throws {
        let session = try await session()
        try snapshot(session, "no-pane", target: .noPane, time: "0:07")
        try snapshot(session, "agent", target: koa("@Worker", location: "/"))
        try snapshot(session, "no-requests", target: VoiceTarget(fixtureItem(1, "zsh", shellLifecycle()), window: "", server: ""))
        try snapshot(session, "no-spoken-replies", target: agent("make the parser accept a comment after the last item of a list"))
        models[0].sink.yield(.problem("The server dropped an update of the context, because the session had too many of them in one minute.", VoiceCode("p")))
        try await wait("the problem is there") { session.problem != nil }
        try snapshot(session, "problem")
        let paused = try await self.session()
        paused.pause()
        try snapshot(paused, "paused")
        let lost = try await self.session()
        models[0].end(.lost(VoiceCode("network_1005")))
        try await wait("the connection is lost") { lost.state == .connecting(.afterLoss) }
        try snapshot(lost, "reconnecting")
    }

    func testRemote() async throws {
        let session = try await session()
        try snapshot(session, "speeches", target: .remote)
        try await say(session, .user, "Run all of them now.", 10000)
        models[0].sink.yield(.delegate(id: "1"))
        try await wait("the request runs") { session.running.count == 1 }
        try snapshot(session, "request", target: .remote)
    }

    private func agent(_ title: String) -> VoiceTarget {
        VoiceTarget(fixtureItem(1, title, agentLifecycle(.idle(.init()))), window: "", server: "")
    }

    private func koa(_ title: String, location: String) -> VoiceTarget {
        var item = fixtureItem(1, title, agentLifecycle(.idle(.init()), name: "koa"), records: [.idle(.init(id: "topic/a", title: "Release checks"))])
        item.pane.surface = .page(.init(page: .init(path: "/"), serving: true))
        return VoiceTarget(item, window: "", server: "", page: .init(location: location, answer: .app(.unknown)))
    }

    private func cards(_ session: VoiceSession, target: VoiceTarget? = nil, time: String = "12:34", input: [Double]? = nil, output: [Double]? = nil,
                          speaks: Bool = false, silenced: Bool = false, _ body: (VoiceCard, String) throws -> Void) throws {
        let config = FileManager.default.temporaryDirectory.appendingPathComponent("card-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: config) }
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        for (mode, background, foreground) in [("light", "fff9ec", "424242"), ("dark", "171717", "c9c9c9")] {
            try configYAML(at: config, background: background, foreground: foreground).write(to: config, atomically: true, encoding: .utf8)
            let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config.path, pasteboard: board))
            let levels = VoiceLevels(input: input ?? quiet, output: output ?? flat, silenced: silenced)
            let card = VoiceCard(runtime: runtime, levels: { levels }, mute: {}, silence: {}, stop: {}, unlisten: { _ in })
            defer { card.close() }
            var content = VoiceCard.Content(session, target: target ?? koa("@koa reference", location: "/?record=topic%2Fa"))
            (content.time, content.speaks) = (time, speaks)
            card.show(content)
            card.contentView?.layoutSubtreeIfNeeded()
            func spinners(_ view: NSView) -> [NSProgressIndicator] { view.subviews.flatMap { ($0 as? NSProgressIndicator).map { [$0] } ?? spinners($0) } }
            card.contentView.map(spinners)?.forEach { $0.stopAnimation(nil) }
            try body(card, mode)
        }
    }

    private func snapshot(_ session: VoiceSession, _ name: String, target: VoiceTarget? = nil, time: String = "12:34", input: [Double]? = nil, output: [Double]? = nil,
                          speaks: Bool = false, silenced: Bool = false, testName: String = #function) throws {
        try cards(session, target: target, time: time, input: input, output: output, speaks: speaks, silenced: silenced) { card, mode in
            let paper = NSWindow(contentRect: card.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            paper.isReleasedWhenClosed = false
            defer { paper.close() }
            let sheet = NSBox()
            (sheet.boxType, sheet.borderWidth, sheet.fillColor) = (.custom, 0, mode == "light" ? NSColor(srgbRed: 1, green: 0.976, blue: 0.925, alpha: 1) : NSColor(srgbRed: 0.09, green: 0.09, blue: 0.09, alpha: 1)) // chrome-allow: the paper of the fixture
            paper.contentView = sheet
            let image = familyImage(of: sheet, hosts: [card])
            checkSnapshot { verifySnapshot(of: image, as: .pixels, named: "\(name)-\(mode)", record: $0, testName: testName) }
        }
    }
}
