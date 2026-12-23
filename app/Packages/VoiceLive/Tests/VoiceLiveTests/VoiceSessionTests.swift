import AVFoundation
import Synchronization
import Testing
@testable import VoiceLive

private let formats = VoiceAudioFormats(input: .init(rate: 48000, channels: 1), output: .init(rate: 44100, channels: 2))

private final class FakeModel: VoiceModel {
    let events: AsyncStream<VoiceModelEvent>
    let sink: AsyncStream<VoiceModelEvent>.Continuation
    let sent = Mutex<[String]>([])
    let audio = Mutex(Data())
    let input = Mutex<(context: String, history: [Caption])>(("", []))
    let starts: Bool
    init(starts: Bool) {
        self.starts = starts
        (events, sink) = AsyncStream.makeStream()
    }
    func start(context: String, history: [Caption]) {
        input.withLock { $0 = (context, history) }
        if starts { sink.yield(.started(VoiceCode("s"))) }
    }
    func send(audio: Data) { self.audio.withLock { $0 += audio } }
    func deliver(_ text: String, for delegation: String?, aloud: Bool) {
        sent.withLock { $0.append("\(delegation ?? "nil") \(aloud ? "say" : "note"): \(text)") }
    }
    let onClose = Mutex<(@Sendable () -> Void)?>(nil)
    func close() {
        onClose.withLock { $0 }?()
        end(.requested, seconds: 7)
    }
    func end(_ end: VoiceModelEnd, text: String? = nil, seconds: Int? = nil) {
        sink.yield(.closed(end, text: text, seconds: seconds))
        sink.finish()
    }
    func user(_ text: String, _ start: Int, _ end: Int) { sink.yield(.caption(.user, text, startMs: start, endMs: end)) }
}

private final class FakeAudio: VoiceAudio {
    typealias Input = @Sendable (Data) -> Void
    let input = Mutex<Input?>(nil)
    let events = Mutex<[String]>([])
    let report = Mutex<(@Sendable (VoiceAudioEvent) -> Void)?>(nil)
    /// Of the first start only.
    let failure = Mutex<VoiceAudioFailure?>(nil)
    let permission: @Sendable () async -> Bool
    init(permission: @escaping @Sendable () async -> Bool = { true }) { self.permission = permission }
    func start(input: @escaping Input, report: @escaping @Sendable (VoiceAudioEvent) -> Void) async throws(VoiceAudioError) {
        events.withLock { $0.append("start") }
        guard await permission() else { throw .microphoneDenied }
        if let failure = failure.withLock({ failure in defer { failure = nil }; return failure }) { throw .failed(failure) }
        self.input.withLock { $0 = input }
        self.report.withLock { $0 = report }
    }
    let plays = Mutex(true)
    /// The queue of a real player, or nil for one that is always empty.
    let queue = Mutex<Double?>(nil)
    func play(_ pcm: Data) -> (ahead: Double, latency: Double)? {
        events.withLock { $0.append("play \(pcm.count / 48)") }
        let now = ProcessInfo.processInfo.systemUptime
        let ahead = queue.withLock { end in
            guard let start = end.map({ max($0, now) }) else { return 0.0 }
            end = start + PCM.seconds(pcm)
            return start - now
        }
        return plays.withLock { $0 } ? (ahead, 0.2) : nil
    }
    func drop() -> Double { events.withLock { $0.append("drop") }; return 0.25 }
    func stop() { events.withLock { $0.append("stop") } }
    func hear(_ pcm: Data) { input.withLock { $0 }?(pcm) }
    func count(_ event: String) -> Int { events.withLock { $0.count { $0 == event } } }
}

private func tone(_ ms: Int, _ amplitude: Double = 0.2) -> Data {
    var data = Data(capacity: ms * 48)
    for i in 0..<ms * 24 {
        withUnsafeBytes(of: Int16(amplitude * 32767 * sin(Double(i) / 24000 * 2 * .pi * 300)).littleEndian) { data.append(contentsOf: $0) }
    }
    return data
}
private func quiet(_ ms: Int) -> Data { Data(count: ms * 48) }

/// One request's stream, driven by the test.
private final class Agent: Sendable {
    let texts = Mutex<[String]>([])
    let streams = Mutex<[AsyncThrowingStream<VoiceUpdate, Error>.Continuation]>([])
    let cancelled = Mutex(0)
    let keys = Mutex(0)
    func focus(_ id: String, context: String? = "file") -> VoiceSession.Focus {
        .init(id: id, label: "agent \(id)", context: context) { [self] text in
            texts.withLock { $0.append(text) }
            return AsyncThrowingStream { stream in
                stream.onTermination = { [self] in if case .cancelled = $0 { cancelled.withLock { $0 += 1 } } }
                streams.withLock { $0.append(stream) }
            }
        }
    }
    func stream(_ index: Int) -> AsyncThrowingStream<VoiceUpdate, Error>.Continuation { streams.withLock { $0[index] } }
}

private struct Failure: LocalizedError { let errorDescription: String? }

@MainActor private final class Chat {
    let agent = Agent()
    let audio: FakeAudio
    var models: [FakeModel] = []
    var keys: [String] = []
    var starts = true
    var traces: [VoiceTrace] = []
    var session: VoiceSession!
    var model: FakeModel { models[models.count - 1] }
    var sent: [String] { model.sent.withLock { $0 } }

    init(audio: FakeAudio = FakeAudio(), key: @escaping @Sendable () async -> String? = { "k" }) {
        self.audio = audio
        session = VoiceSession(focus: agent.focus("a"), audio: audio, key: { [agent] in
            agent.keys.withLock { $0 += 1 }
            return await key()
        }) { [unowned self] key in
            keys.append(key)
            models.append(FakeModel(starts: starts))
            return model
        }
        session.trace = { [unowned self] in traces.append($0) }
        session.pace = .init(backoff: 0.01, maxBackoff: 0.02, context: 0, settle: 0.03, inputGap: 1000)
    }
    func live() async -> Chat {
        session.start()
        await until { session.state == .live }
        return self
    }
    /// The user's words and the delegation, until the agent has the text.
    func ask(_ text: String, _ id: String, at start: Int) async {
        let before = agent.texts.withLock { $0.count }
        model.user(text, start, start + 500)
        model.sink.yield(.delegate(id: id))
        await until { agent.streams.withLock { $0.count } == before + 1 }
    }
    /// Until the session has read all events of the model.
    func handled() async {
        model.sink.yield(.problem("mark", VoiceCode("mark")))
        await until { traces.contains(.problem(VoiceCode("mark"))) }
    }
    func stopped() async {
        session.stop()
        await until { session.state == .ended(.stopped) }
    }
}

@MainActor private func until(_ done: () -> Bool, _ line: SourceLocation = #_sourceLocation) async {
    let end = ContinuousClock.now + .seconds(5)
    while !done(), ContinuousClock.now < end { try? await Task.sleep(for: .milliseconds(2)) }
    #expect(done(), sourceLocation: line)
}

@MainActor @Test func severalRequestsRunAtOnceAndALateResultNamesItsSource() async {
    let chat = await Chat().live()
    await chat.ask("Fix the parser.", "1", at: 1000)
    chat.session.focus = chat.agent.focus("b")
    await chat.ask("Build the page.", "2", at: 9000)
    #expect(chat.session.running.map(\.text) == ["Fix the parser.", "Build the page."])
    #expect(chat.agent.texts.withLock { $0 } == ["Fix the parser.", "Build the page."])
    chat.agent.stream(1).yield(.note("queued"))
    chat.agent.stream(1).yield(.say("built"))
    chat.agent.stream(1).finish()
    await until { chat.session.running.count == 1 }
    chat.agent.stream(0).yield(.say("fixed"))
    chat.agent.stream(0).finish(throwing: Failure(errorDescription: "no disk"))
    await until { chat.session.running.isEmpty }
    #expect(chat.sent.dropFirst() == [
        "2 note: queued", "2 say: built",
        "1 say: This comes from agent a. Begin with the words: agent a says. fixed",
        "1 say: This comes from agent a. Begin with the words: agent a says. The request failed: no disk",
    ])
    #expect(chat.agent.cancelled.withLock { $0 } == 0)
    await chat.stopped()
}

@MainActor @Test func aRequestIsOnlyTheUsersWordsSinceTheLastOne() async {
    let chat = await Chat().live()
    chat.session.pace.settle = 0.3
    chat.model.user("Where is", 1000, 1400)
    chat.model.sink.yield(.caption(.voice, "Let me ask.", startMs: 1300, endMs: 1500))
    chat.model.sink.yield(.delegate(id: "1"))
    chat.model.user(" the parser?", 1400, 1900)
    await until { chat.agent.texts.withLock { $0.count } == 1 }
    await chat.ask("And the tests?", "2", at: 9000)
    #expect(chat.agent.texts.withLock { $0 } == ["Where is the parser?", "And the tests?"])
    chat.model.sink.yield(.caption(.voice, "Sure.", startMs: 9900, endMs: 9950))
    chat.model.sink.yield(.delegate(id: "3"))
    await until { chat.sent.count == 1 }
    #expect(chat.sent[0].hasPrefix("3 note: No words of the user"))
    #expect(chat.agent.texts.withLock { $0.count } == 2)
    #expect(chat.traces.contains(.delegationWithoutWords))
    await chat.stopped()
}

@MainActor @Test func smallTalkBeforeAFocusSwitchGoesToNobody() async {
    let chat = await Chat().live()
    chat.audio.hear(quiet(1000))
    chat.model.user("Nice weather.", 100, 900)
    await until { chat.session.captions.count == 1 }
    chat.audio.hear(quiet(3000))
    chat.session.focus = chat.agent.focus("b")
    chat.audio.hear(quiet(3000))
    await chat.ask("Build the page.", "1", at: 5000)
    chat.session.focus = chat.agent.focus("a")
    chat.audio.hear(quiet(6000))
    await chat.ask("Run it.", "2", at: 12000)
    #expect(chat.agent.texts.withLock { $0 } == ["Build the page.", "Run it."])
    #expect(chat.session.running.map(\.focus.id) == ["b", "a"])
    await chat.stopped()
}

@MainActor @Test func aClickDuringASentenceDoesNotMoveIt() async {
    let chat = await Chat().live()
    chat.audio.hear(quiet(1000) + tone(300))
    chat.session.focus = chat.agent.focus("b")
    chat.audio.hear(tone(700))
    await chat.ask("Fix the parser.", "1", at: 1800)
    #expect(chat.session.running.map(\.focus.id) == ["a"])
    await chat.stopped()
}

@MainActor @Test func aNewFocusBeginsAnUtteranceOnlyAfterASentence() async {
    for (first, taken, count) in [("Fix the", false, 1), ("Fix the parser.", false, 2), ("直して。", false, 2), ("Fix the parser", true, 2)] {
        let chat = await Chat().live()
        chat.audio.hear(quiet(1000))
        if taken { await chat.ask(first, "1", at: 200) } else { chat.model.user(first, 200, 700) }
        await until { chat.session.captions.count == 1 }
        chat.session.focus = chat.agent.focus("b")
        chat.model.user(" build it", 1100, 1500)
        await chat.handled()
        #expect(chat.session.captions.count == count, "\(first) \(taken)")
        chat.model.sink.yield(.delegate(id: "2"))
        await until { chat.session.running.count == (taken ? 2 : 1) }
        #expect(chat.session.running.last?.focus.id == (count == 1 ? "a" : "b"))
        #expect(chat.session.running.last?.text == (count == 1 ? "Fix the build it" : "build it"))
        await chat.stopped()
    }
}

@MainActor @Test func aRequestLeavesOutTheTalkThatTheVoiceHasAnswered() {
    let agent = Agent()
    /// "a:" and "b:" are the user's words in a focus, "v:" and "x:" a complete and an interrupted reply.
    func request(_ lines: String...) -> [String] {
        let spoken = lines.enumerated().map { index, line in
            let (kind, text) = (String(line.prefix(1)), String(line.dropFirst(2)))
            let user = ["a", "b"].contains(kind)
            return VoiceSession.Spoken(caption: Caption(id: index, speaker: user ? .user : .voice, text: text), session: 1, endMs: 0,
                                       focus: user ? agent.focus(kind) : nil, pending: user ? text : "", interrupted: kind == "x")
        }
        return VoiceSession.request(spoken).map { spoken[$0].pending }
    }
    #expect(request("a:How are you?", "v:Fine, thanks.", "a:Fix the test.") == ["Fix the test."])
    #expect(request("a:Fix the test.", "v:Which one?", "a:The one in koa.") == ["Fix the test.", "The one in koa."])
    #expect(request("a:Fix it.", "v:He asked “which？” ", "a:The test.", "v:Where?", "a:In koa.") == ["Fix it.", "The test.", "In koa."])
    #expect(request("a:Fix the test.", "x:Well, I", "a:The one in koa.") == ["Fix the test.", "The one in koa."])
    #expect(request("a:Fix the test.", "a:The one in koa.") == ["Fix the test.", "The one in koa."])
    #expect(request("a:Fix the test.", "v:I'll pass that on.") == ["Fix the test."])
    #expect(request("a:Hi.", "v:Which one?", "v:Never mind.", "a:Fix it.") == ["Fix it."])
    #expect(request("a:Hi.", "v:Hello.", "v:What now?", "a:Fix it.") == ["Hi.", "Fix it."])
    #expect(request("a:Hi.", "b:Fix it.") == ["Fix it."])
    #expect(request("v:Hello.") == [])
}

@MainActor @Test func anUtteranceAndItsClarificationAreTwoLines() async {
    let chat = await Chat().live()
    chat.model.user("How are you?", 0, 500)
    chat.model.sink.yield(.caption(.voice, "Fine.", startMs: 1000, endMs: 1500))
    chat.model.user("Fix the test.", 3000, 3500)
    chat.model.sink.yield(.caption(.voice, "Which one?", startMs: 4000, endMs: 4500))
    chat.model.user("The one in koa.", 5200, 5800)
    chat.model.sink.yield(.caption(.voice, "I'll pass that on.", startMs: 5900, endMs: 6500))
    chat.model.sink.yield(.delegate(id: "1"))
    await until { chat.agent.texts.withLock { $0.count } == 1 }
    #expect(chat.agent.texts.withLock { $0 } == ["Fix the test.\nThe one in koa."])
    #expect(chat.session.captions.last?.text == "I'll pass that on.")
    await chat.stopped()
}

@MainActor @Test func aCancelEndsOnlyItsRequest() async {
    let chat = await Chat().live()
    await chat.ask("Fix the parser.", "1", at: 1000)
    await chat.ask("Build the page.", "2", at: 9000)
    chat.session.cancel(chat.session.running[0].id)
    #expect(chat.session.running.map(\.text) == ["Build the page."])
    await until { chat.agent.cancelled.withLock { $0 } == 1 }
    #expect(chat.sent == ["1 note: The user stopped listening to this request. The work can go on, but no result will come."])
    await chat.stopped()
}

@MainActor @Test func aCancelForgetsAResultThatIsSpoken() async {
    let chat = await Chat().live()
    await chat.ask("Fix the parser.", "1", at: 1000)
    chat.agent.stream(0).yield(.say("half"))
    await until { chat.sent.count == 1 }
    chat.session.cancel(chat.session.running[0].id)
    chat.model.end(.lost(VoiceCode("network_1005")))
    await until { chat.models.count == 2 && chat.session.state == .live }
    await chat.handled()
    #expect(chat.sent.isEmpty)
    await chat.stopped()
}

@MainActor @Test func contextIsSentOnceAndTheNewestTextWins() async {
    let chat = Chat()
    chat.session.pace.context = 0.1
    _ = await chat.live()
    chat.session.focus = chat.agent.focus("b")
    chat.session.focus = chat.agent.focus("a")
    chat.session.focus = chat.agent.focus("a", context: "old")
    chat.session.focus = chat.agent.focus("a", context: "new")
    await until { chat.sent.count == 1 }
    chat.session.focus = chat.agent.focus("a", context: "new")
    chat.session.focus = chat.agent.focus("a", context: "newer")
    await until { chat.sent.count == 2 }
    #expect(chat.sent[0].hasPrefix("nil note: Focus update.") && chat.sent[0].hasSuffix("now: new"))
    #expect(chat.sent[1].hasSuffix("now: newer"))
    chat.session.pace.context = 0
    chat.session.focus = chat.agent.focus("b", context: nil)
    chat.session.focus = chat.agent.focus("b", context: "known")
    #expect(chat.sent.count == 3 && chat.sent[2].hasSuffix("now: known"))
    await chat.stopped()
}

@MainActor @Test func aRenewalKeepsTheTalkAndTheRequests() async {
    let chat = await Chat().live()
    await chat.ask("Fix the parser.", "1", at: 1000)
    chat.starts = false
    chat.model.end(.expired, seconds: 40)
    await until { chat.models.count == 2 }
    #expect(chat.session.state == .connecting(.afterExpiry))
    let input = chat.model.input.withLock { $0 }
    #expect(input.context.contains("agent a") && input.context.hasSuffix("still running. Do not request them again, and do not speak until the user speaks or a result arrives:\n- Fix the parser."))
    #expect(input.history.map(\.text) == ["Fix the parser."])
    chat.agent.stream(0).yield(.note("half"))
    chat.agent.stream(0).yield(.say("fixed"))
    await until { chat.traces.count { if case .sessionEnded = $0 { true } else { false } } == 1 }
    chat.model.sink.yield(.started(VoiceCode("t")))
    await until { chat.sent.count == 2 }
    #expect(chat.sent == ["nil note: This comes from agent a. half",
                          "nil say: This comes from agent a. Begin with the words: agent a says. fixed"])
    chat.model.user("Next", 100, 300)
    await until { chat.session.captions.count == 2 }
    await chat.stopped()
    let billed = chat.traces.map { if case .sessionEnded(_, _, let seconds) = $0 { seconds } else { nil } }.compactMap(\.self)
    #expect(billed == [40, 7])
}

@MainActor @Test func aLossConnectsAgainUntilItWorks() async {
    let chat = Chat()
    chat.starts = false
    chat.session.start()
    for count in 1...4 {
        await until { chat.models.count == count }
        if count > 1 { #expect(chat.session.state == .connecting(.afterLoss)) }
        chat.model.end(.lost(VoiceCode("network_1009")))
    }
    chat.starts = true
    await until { chat.session.state == .live }
    #expect(chat.audio.count("start") == 1)
    await chat.stopped()
    chat.session.start()
    #expect(chat.session.state == .ended(.stopped))
}

@MainActor @Test func aRateLimitIsTriedThreeTimes() async {
    let chat = Chat()
    chat.starts = false
    chat.session.start()
    for count in 1...3 {
        await until { chat.models.count == count }
        chat.model.end(.throttled(VoiceCode("http429")))
    }
    await until { chat.session.state == .ended(.refused(.throttled)) }
    #expect(chat.models.count == 3)
}

@MainActor @Test func aResultThatWasNotHeardIsSaidAgainInTheNextSession() async {
    let chat = await Chat().live()
    await chat.ask("Fix the parser.", "1", at: 1000)
    for (index, text) in ["one", "two"].enumerated() {
        chat.agent.stream(0).yield(.say(text))
        await until { chat.sent.count == index + 1 }
        guard index == 0 else { break }
        chat.model.sink.yield(.audio(tone(100) + quiet(700)))
        await until { chat.traces.contains { if case .outputEnded = $0 { true } else { false } } }
    }
    chat.agent.stream(0).finish()
    await until { chat.session.running.isEmpty }
    chat.model.end(.lost(VoiceCode("network_1005")))
    await until { chat.models.count == 2 && chat.sent.count == 1 }
    #expect(chat.sent == ["nil say: This comes from agent a. Begin with the words: agent a says. two"])
    chat.session.pause()
    chat.session.resume()
    await until { chat.models.count == 3 && chat.sent.count == 1 }
    #expect(chat.sent[0].hasSuffix("two"))
    await chat.stopped()
}

@MainActor @Test func aResultInALostPlaybackIsNotHeard() async {
    let chat = await Chat().live()
    await chat.ask("Fix the parser.", "1", at: 1000)
    chat.agent.stream(0).yield(.say("fixed"))
    await until { chat.sent.count == 1 }
    chat.model.sink.yield(.audio(tone(100)))
    await until { chat.audio.count("play 100") == 1 }
    chat.audio.report.withLock { $0 }?(.playbackLost)
    await until { chat.traces.contains { if case .outputEnded = $0 { true } else { false } } }
    chat.model.end(.lost(VoiceCode("x")))
    await until { chat.models.count == 2 && chat.sent.count == 1 }
    #expect(chat.sent[0].hasSuffix("fixed"))
    await chat.stopped()
}

@MainActor @Test func aResultCutByADeviceChangeIsSaidAgainOnce() async {
    for plays in [true, false] {
        let chat = await Chat().live()
        await chat.ask("Fix the parser.", "1", at: 1000)
        chat.agent.stream(0).yield(.say("fixed"))
        await until { chat.sent.count == 1 }
        chat.audio.plays.withLock { $0 = plays }
        chat.model.sink.yield(.audio(tone(100)))
        await until { chat.audio.count("play 100") == 1 }
        let report = chat.audio.report.withLock { $0 }
        if plays { report?(.playbackLost) }
        chat.audio.plays.withLock { $0 = true }
        report?(.changed(.restarted(formats)))
        await until { chat.sent.count == 2 }
        #expect(chat.sent == ["1 say: fixed", "1 say: fixed"])
        chat.model.sink.yield(.audio(tone(120) + quiet(700)))
        await until { chat.traces.count { if case .outputEnded = $0 { true } else { false } } == (plays ? 2 : 1) }
        report?(.playbackLost)
        report?(.changed(.restarted(formats)))
        await until { chat.traces.count { $0 == .audio(.restarted(formats)) } == 2 }
        #expect(chat.sent.count == 2)
        await chat.stopped()
    }
}

@MainActor @Test func aNewContextWaitsForTheRequestOfTheSentence() async {
    let chat = await Chat().live()
    await chat.ask("Look.", "1", at: 0)
    chat.audio.hear(tone(300))
    await until { chat.session.speaking == .user }
    chat.session.focus = chat.agent.focus("b")
    chat.audio.hear(tone(200))
    // The tick that shows the end of the speech has also offered the context.
    await until {
        chat.audio.hear(quiet(20))
        return chat.session.speaking == .nobody
    }
    chat.agent.stream(0).yield(.note("half"))
    await until { !chat.sent.isEmpty }
    #expect(chat.sent == ["1 note: This comes from agent a. half"])
    await chat.ask("Fix the parser.", "2", at: 100)
    await until { chat.sent.count == 2 }
    #expect(chat.sent[1].contains("agent b"))
    await chat.stopped()
}

@MainActor @Test func aCloseLeavesNoProblemAndAFragmentWithoutWordsNoCaption() async {
    let chat = await Chat().live()
    chat.model.user(" ", 1000, 1200)
    chat.model.user("Hi", 4000, 4200)
    await until { !chat.session.captions.isEmpty }
    #expect(chat.session.captions.map(\.text) == ["Hi"])
    let model = chat.model
    model.onClose.withLock { $0 = { model.sink.yield(.problem("pending", VoiceCode("context_injection_incomplete"))) } }
    await chat.stopped()
    #expect(chat.session.problem == nil && chat.traces.contains(.problem(VoiceCode("context_injection_incomplete"))))
}

@MainActor @Test func theKeyIsReadOnceAndBeforeTheMicrophone() async {
    let (answer, sink) = AsyncStream.makeStream(of: String?.self)
    let chat = Chat { for await answer in answer { return answer }; return nil }
    chat.session.start()
    await until { chat.agent.keys.withLock { $0 } == 1 }
    chat.session.pause()
    sink.yield("k")
    await until { if case .read = chat.session.key { true } else { false } }
    #expect(chat.session.state == .paused && chat.audio.count("start") == 0)
    chat.session.resume()
    await until { chat.session.state == .live }
    chat.model.end(.expired)
    await until { chat.models.count == 2 && chat.session.state == .live }
    chat.session.pause()
    chat.session.resume()
    await until { chat.models.count == 3 && chat.session.state == .live }
    #expect(chat.agent.keys.withLock { $0 } == 1)
    await chat.stopped()

    let none = Chat { nil }
    none.session.start()
    await until { none.session.state == .ended(.noKey) }
    #expect(none.audio.count("start") == 0)
}

@MainActor @Test func aStopDuringTheKeyQuestionOpensNoMicrophone() async {
    let (answer, sink) = AsyncStream.makeStream(of: String?.self)
    let chat = Chat {
        for await _ in answer { break }
        return "k"
    }
    chat.session.start()
    await until { chat.agent.keys.withLock { $0 } == 1 }
    await chat.stopped()
    sink.yield("k")
    await until { if case .read = chat.session.key { true } else { false } }
    #expect(chat.audio.count("start") == 0 && chat.models.isEmpty && chat.session.state == .ended(.stopped))
}

@MainActor @Test func silenceThatWaitsDoesNotDelayTheNextAnswer() async {
    let chat = Chat()
    chat.audio.queue.withLock { $0 = 0 }
    _ = await chat.live()
    func output(_ chunks: [Data]) { chunks.forEach { chat.model.sink.yield(.audio($0)) } }
    output(Array(repeating: quiet(50), count: 10))
    output([quiet(40) + tone(10), tone(100)] + Array(repeating: quiet(50), count: 8) + [tone(100)])
    await until { chat.audio.count("play 100") == 2 }
    await until { chat.traces.contains { if case .outputEnded = $0 { true } else { false } } }
    let starts = chat.traces.compactMap { if case .outputStarted(let inMs) = $0 { inMs } else { nil } }
    #expect(starts.count == 1 && starts.allSatisfy { $0 <= 200 + 150 + 40 }, "200 ms are the device's")
    let lengths = chat.traces.compactMap { if case .outputEnded(let ms, _) = $0 { ms } else { nil } }
    #expect(lengths.count == 1 && lengths.allSatisfy { (600...625).contains($0) })
    await chat.stopped()
}

@Test func aSkipLeavesTheCushionBeforeTheNextSound() {
    for chunk in [50, 100] {
        let seconds = Double(chunk) / 1000
        for silent in 0...12 {
            var (floor, end, skipped) = (Floor(), 0.0, 0)
            func output(_ pcm: Data, at time: Double) {
                guard floor.admits(pcm, at: time) else { return skipped += 1 }
                let start = max(end, time)
                end = start + PCM.seconds(pcm)
                _ = floor.play(pcm, at: start + 0.2, latency: 0.2)
            }
            for _ in 0..<500 / chunk { output(quiet(chunk), at: 0) }
            for index in 0..<silent { output(quiet(chunk), at: Double(index + 1) * seconds) }
            let first = Double(silent + 1) * seconds
            #expect(skipped > 0 && end - first >= Floor.jitter - 1e-6 && end - first < Floor.jitter + seconds, "\(chunk) ms, \(silent) silent")

            skipped = 0
            output(tone(chunk), at: first)
            for _ in 0..<1000 / chunk { output(quiet(chunk), at: first) }
            #expect(skipped == 400 / chunk - 1, "silence of 0.6 s belongs to the speech, and the chunk after it ends the speech")
            output(tone(chunk, 0.00045), at: first)
            #expect(skipped == 400 / chunk - 1, "-70 dBFS can be the start of a word")
        }
    }
}

private let flat = [Double](repeating: -60, count: 4)

/// Whether each level is the expected one; `tone` has -17 dBFS.
private func near(_ levels: [Double], _ expected: [Double]) -> Bool { levels.count == expected.count && zip(levels, expected).allSatisfy { abs($0 - $1) < 0.5 } }

@Test func theOutputLevelsAreThoseOfTheSoundThatIsHeard() {
    var floor = Floor()
    func output(at time: Double) -> [Double] { floor.levels(at: time, muted: false).output }
    // It comes at 8.0 and is heard from 9.6 on, a line of the grid.
    _ = floor.play(tone(160) + tone(80, 0.02) + tone(800), at: 9.6, latency: 0.2)
    #expect(output(at: 8.01) == flat && output(at: 9.67) == flat)
    #expect(near(output(at: 9.69), [-60, -60, -60, -17]))
    #expect(near(output(at: 9.77), [-60, -60, -17, -17]))
    #expect(near(output(at: 9.85), [-60, -17, -17, -37]))
    #expect(near(output(at: 9.93), [-17, -17, -37, -17]))
    _ = floor.cutVoice(at: 9.92)
    #expect(near(output(at: 9.93), [-17, -17, -37, -17]))
    #expect(near(output(at: 10.09), [-37, -17, -60, -60]))
    #expect(output(at: 10.25) == flat)
}

@Test func theInputLevelsHaveNoHolesAndMoveByWholeSamples() {
    var floor = Floor()
    func input(at time: Double) -> [Double] { floor.levels(at: time, muted: false).input }
    #expect(input(at: 0) == flat)
    for index in 0..<8 { _ = floor.hear(tone(100), at: Double(index) * 0.1, real: true) }
    #expect(near(input(at: 0.8), [-17, -17, -17, -17]) && near(input(at: 1.2), [-17, -17, -17, -17]))
    let before = input(at: 0.8)
    _ = floor.hear(tone(80, 0.02), at: 0.8, real: true)
    #expect(input(at: 0.88).dropLast() == before.dropFirst() && near(Array(input(at: 0.88).suffix(1)), [-37]))
    #expect(floor.levels(at: 0.88, muted: true).input == flat)
    #expect(input(at: 1.4) == flat, "no input is silence")
}

@MainActor @Test func silenceLastsUntilTheUserSpeaks() async {
    let chat = await Chat().live()
    chat.session.silence()
    chat.audio.hear(quiet(400))
    #expect(chat.session.levels.silenced)
    chat.audio.hear(tone(400))
    #expect(!chat.session.levels.silenced)
    await chat.stopped()
}

@MainActor @Test func aProblemGoesWhenTheUserGoesOnLater() async {
    let chat = await Chat().live()
    var start = 0
    func problem(_ text: String) async {
        chat.model.sink.yield(.problem(text, VoiceCode("p")))
        await until { chat.session.problem == text }
    }
    func say(_ speaker: Caption.Speaker, _ text: String, after gap: Int = 5000) async {
        start += gap
        chat.model.sink.yield(.caption(speaker, text, startMs: start, endMs: start))
        await until { chat.session.captions.contains { $0.speaker == speaker && $0.text.hasSuffix(text) } }
    }
    await say(.user, "One")
    await problem("first")
    chat.session.pace.problem = 1000
    await say(.user, "Two")
    #expect(chat.session.problem == "first", "it is too new")
    chat.session.pace.problem = 0
    await say(.user, " and more", after: 100)
    await say(.voice, "Yes.")
    #expect(chat.session.problem == "first", "no new utterance of the user")
    await say(.user, "Three")
    #expect(chat.session.problem == nil)

    chat.session.pace.problem = 1000
    await problem("last")
    chat.model.end(.lost(VoiceCode("network")))
    await until { chat.models.count == 2 && chat.session.state == .live }
    #expect(chat.session.problem == nil)
    await chat.stopped()
}

@MainActor @Test func aMutedMicrophoneIsFlatAtOnce() async {
    let chat = await Chat().live()
    chat.audio.hear(tone(400))
    #expect(chat.session.levels.input.allSatisfy { $0 > -20 })
    chat.session.muted = true
    #expect(chat.session.levels.input == flat)
    chat.session.muted = false
    #expect(chat.session.levels.input == flat)
    await chat.stopped()
}

@MainActor @Test func aRefusalEndsTheChat() async {
    for (refusal, end) in [(VoiceModelEnd.keyRefused(VoiceCode("http401")), VoiceEnd.keyRefused), (.refused(VoiceCode("invalid_model")), .refused(.server("no such model"))), (.httpRefused(404), .refused(.http(404))), (.content, .refused(.content))] {
        let chat = Chat()
        chat.starts = false
        chat.session.start()
        await until { chat.models.count == 1 }
        chat.model.end(refusal, text: "no such model")
        await until { chat.session.state == .ended(end) }
        #expect(chat.models.count == 1)
        #expect(chat.audio.count("stop") == 1)
    }
}

@Test func aRefusalIsKnownByItsStatusOrCode() {
    #expect(GPTLive.end(status: 401) == .keyRefused(VoiceCode("http401")))
    #expect(GPTLive.end(status: 404) == .httpRefused(404))
    #expect([408, 503].map(GPTLive.end(status:)) == [.lost(VoiceCode("http408")), .lost(VoiceCode("http503"))])
    #expect(GPTLive.end(status: 429) == .throttled(VoiceCode("http429")))
    #expect(GPTLive.end(code: "quota_exceeded", type: "rate_limit_exceeded") == .refused(VoiceCode("quota_exceeded")))
    #expect(GPTLive.end(code: nil, type: "authentication_error") == .keyRefused(VoiceCode("authentication_error")))
    #expect(GPTLive.end(code: "insufficient_quota", type: nil) == .refused(VoiceCode("insufficient_quota")))
    #expect(["fix the parser", "sk-abc"].map { VoiceCode($0).description } == ["unknown", "unknown"])
}

@MainActor @Test func aPauseHoldsAResultUntilTheResume() async {
    let chat = await Chat().live()
    await chat.ask("Fix the parser.", "1", at: 1000)
    chat.session.pause()
    #expect(chat.session.state == .paused && chat.audio.count("stop") == 1)
    for note in ["1", "2", "3", "4"] { chat.agent.stream(0).yield(.note(note)) }
    chat.agent.stream(0).yield(.say("fixed"))
    chat.agent.stream(0).finish()
    await until { chat.session.running.isEmpty }
    #expect(chat.models.count == 1)
    chat.session.resume()
    await until { chat.models.count == 2 && chat.sent.count == 4 }
    #expect(chat.sent == ["2", "3", "4"].map { "nil note: This comes from agent a. \($0)" }
        + ["nil say: This comes from agent a. Begin with the words: agent a says. fixed"])
    #expect(chat.audio.count("start") == 2)
    await chat.stopped()
}

@MainActor @Test func aStopEndsEveryState() async {
    let connecting = Chat()
    connecting.starts = false
    connecting.session.start()
    await until { connecting.models.count == 1 }
    await connecting.stopped()

    for wish in ["stop", "resume"] {
        let waiting = Chat()
        waiting.starts = false
        waiting.session.pace.backoff = 1000
        waiting.session.pace.maxBackoff = 1000
        waiting.session.start()
        for count in 1...2 {
            await until { waiting.models.count == count }
            waiting.model.end(.lost(VoiceCode("x")))
        }
        await until { waiting.session.resting != nil }
        if wish == "resume" {
            waiting.session.pause()
            waiting.session.resume()
            await until { waiting.models.count == 3 }
        }
        await waiting.stopped()
        #expect(waiting.models.count == (wish == "stop" ? 2 : 3))
        #expect(waiting.audio.count("start") == (wish == "stop" ? 1 : 2))
    }

    let paused = await Chat().live()
    await paused.ask("Fix the parser.", "1", at: 1000)
    paused.session.pause()
    await paused.stopped()
    #expect(paused.models.count == 1 && paused.session.running.isEmpty)
    await until { paused.agent.cancelled.withLock { $0 } == 1 }
}

@MainActor @Test func theWishCountsAfterThePermissionQuestion() async {
    for (wish, sessions) in [("stop", 0), ("pause", 1), ("both", 1)] {
        let (answer, sink) = AsyncStream.makeStream(of: Bool.self)
        let chat = Chat(audio: FakeAudio { for await answer in answer { return answer }; return true })
        chat.session.start()
        await until { chat.audio.count("start") == 1 }
        if wish == "stop" { chat.session.stop() } else { chat.session.pause() }
        if wish == "both" { chat.session.resume() }
        sink.yield(true)
        sink.finish()
        if wish == "pause" {
            await until { chat.audio.count("stop") == 2 }
            #expect(chat.session.state == .paused && chat.models.isEmpty)
            chat.session.resume()
        }
        await until { chat.session.state == (wish == "stop" ? .ended(.stopped) : .live) }
        #expect(chat.models.count == sessions)
        #expect(chat.audio.count("start") == (wish == "stop" ? 1 : 2), "a stopped start is not used")
        await chat.stopped()
    }
}

@MainActor @Test func aPauseDuringAStartThatFailsKeepsTheChat() async {
    let (answer, sink) = AsyncStream.makeStream(of: Bool.self)
    let chat = Chat(audio: FakeAudio { for await answer in answer { return answer }; return true })
    chat.audio.failure.withLock { $0 = .noMicrophone }
    chat.session.start()
    await until { chat.audio.count("start") == 1 }
    chat.session.pause()
    sink.yield(true)
    sink.finish()
    await until { chat.audio.failure.withLock { $0 } == nil }
    chat.session.resume()
    await until { chat.session.state == .live }
    #expect(chat.audio.count("start") == 2)
    await chat.stopped()
}

@MainActor @Test func aDeniedMicrophoneOpensNoSession() async {
    let chat = Chat(audio: FakeAudio { false })
    chat.session.start()
    await until { chat.session.state == .ended(.microphoneDenied) }
    #expect(chat.models.isEmpty)
}

@MainActor @Test func theUsersSpeechDropsTheVoice() async {
    let chat = await Chat().live()
    chat.model.user("Hi.", 0, 200)
    chat.model.sink.yield(.caption(.voice, "Well, I", startMs: 300, endMs: 700))
    chat.model.sink.yield(.audio(tone(400)))
    await until { chat.audio.count("play 400") == 1 }
    chat.audio.hear(tone(80) + quiet(120))
    #expect(chat.audio.count("drop") == 0)
    chat.audio.hear(tone(200))
    #expect(chat.audio.count("drop") == 1)
    chat.model.sink.yield(.audio(tone(420)))
    await chat.handled()
    #expect(chat.audio.count("play 420") == 0)
    #expect(chat.traces.contains(.dropped(ms: 250, .userSpoke)))
    await chat.ask("Fix it.", "1", at: 3000)
    #expect(chat.agent.texts.withLock { $0 } == ["Hi.\nFix it."])
    #expect(chat.traces.contains { if case .interrupted(_, let level) = $0 { level == -17 } else { false } })
    await chat.stopped()
}

@MainActor @Test func silenceLastsUntilAResult() async {
    let chat = await Chat().live()
    await chat.ask("Fix the parser.", "1", at: 1000)
    chat.model.sink.yield(.audio(tone(400)))
    await until { chat.audio.count("play 400") == 1 }
    #expect(!chat.session.levels.silenced)
    chat.session.silence()
    #expect(chat.audio.count("drop") == 1 && chat.session.levels.silenced)
    chat.model.sink.yield(.audio(tone(420)))
    await chat.handled()
    #expect(chat.audio.count("play 420") == 0 && chat.session.levels.silenced)
    chat.agent.stream(0).yield(.say("fixed"))
    await until { chat.sent.count == 1 }
    #expect(!chat.session.levels.silenced)
    chat.model.sink.yield(.audio(tone(440)))
    await until { chat.audio.count("play 440") == 1 }
    await chat.stopped()
}

@MainActor @Test func aMutedMicrophoneSendsZeros() async {
    let chat = await Chat().live()
    chat.session.muted = true
    chat.audio.hear(tone(200))
    #expect(chat.model.audio.withLock { $0 } == quiet(200))
    chat.session.muted = false
    chat.audio.hear(tone(200))
    #expect(chat.model.audio.withLock { $0 } == quiet(200) + tone(200))
    await chat.stopped()
}

@MainActor @Test func anUnheardFocusGetsSilenceAndTheWordsBeforeItStayARequest() async {
    let chat = await Chat().live()
    func audio() -> Data { chat.model.audio.withLock { $0 } }
    let before = quiet(200) + tone(400)
    chat.audio.hear(before)
    chat.session.focus = .init(id: "", label: "nothing", context: "covered", isHeard: false) { _ in AsyncThrowingStream { $0.finish() } }
    #expect(chat.session.levels.input == flat)
    chat.audio.hear(tone(300))
    chat.session.muted = true
    chat.session.muted = false
    chat.audio.hear(tone(300))
    #expect(audio() == before + quiet(600))

    await chat.ask("Fix the parser.", "1", at: 300)
    #expect(chat.session.running.map(\.focus.id) == ["a"])
    await until {
        chat.audio.hear(tone(20))
        return chat.sent.count == 1
    }
    #expect(chat.sent[0].hasSuffix("now: covered"))
    chat.agent.stream(0).yield(.say("fixed"))
    await until { chat.sent.count == 2 }
    #expect(chat.sent[1] == "1 say: This comes from agent a. Begin with the words: agent a says. fixed")

    chat.model.end(.expired)
    await until { chat.models.count == 2 && chat.session.state == .live }
    #expect(chat.model.input.withLock { $0.context }.contains("now: covered"))
    chat.audio.hear(tone(100))
    chat.session.muted = true
    chat.session.focus = chat.agent.focus("a")
    chat.audio.hear(tone(100))
    #expect(audio() == quiet(200))
    chat.session.muted = false
    await until {
        chat.audio.hear(tone(20))
        return audio().contains { $0 != 0 }
    }
    await chat.stopped()
}

@Test func aSoundFromBeforeTheReturnThatComesLateIsSilent() {
    let model = FakeModel(starts: false), line = Line(FakeAudio())
    line.model(model)
    line.skip(before: 10)
    _ = line.hear(tone(100), at: 10.29)
    #expect(model.audio.withLock { $0 } == quiet(100))
    _ = line.hear(tone(100), at: 10.31)
    #expect(model.audio.withLock { $0 } == quiet(100) + tone(100))
}

@MainActor @Test func aRefusalOfAReplacedKeyDoesNotEndTheChat() async {
    for refusal in [VoiceModelEnd.keyRefused(VoiceCode("http401")), .refused(VoiceCode("insufficient_quota"))] {
        let (answers, sink) = AsyncStream.makeStream(of: String.self)
        let chat = Chat { for await answer in answers { return answer }; return nil }
        chat.starts = false
        sink.yield("old")
        chat.session.start()
        await until { chat.models.count == 1 }
        chat.session.forgetKey()
        sink.yield("new")
        chat.model.end(refusal)
        await until { chat.models.count == 2 }
        #expect(chat.keys == ["old", "new"])
        chat.model.end(refusal)
        await until { if case .ended = chat.session.state { true } else { false } }
        #expect(chat.models.count == 2)
    }
}

@MainActor @Test func aReplacedKeyIsReadBeforeTheNextConnection() async {
    let (answers, sink) = AsyncStream.makeStream(of: String.self)
    let chat = Chat { for await answer in answers { return answer }; return nil }
    chat.session.start()
    await until { chat.agent.keys.withLock { $0 } == 1 }
    chat.session.forgetKey()
    sink.yield("old")
    sink.yield("one")
    await until { chat.session.state == .live }
    #expect(chat.keys == ["one"], "the answer came from before the change")
    chat.session.forgetKey()
    sink.yield("two")
    await chat.handled()
    #expect(chat.models.count == 1 && chat.session.state == .live)
    chat.starts = false
    (chat.session.pace.backoff, chat.session.pace.maxBackoff) = (1000, 1000)
    chat.model.end(.lost(VoiceCode("x")))
    await until { chat.models.count == 2 }
    chat.model.end(.lost(VoiceCode("x")))
    await until { chat.session.resting != nil }
    chat.session.forgetKey()
    sink.yield("three")
    await until { chat.models.count == 3 }
    #expect(chat.keys == ["one", "two", "three"])
    await chat.stopped()
}

@MainActor @Test func inputThatNeverComesOrStopsEndsTheChat() async {
    for hears in [false, true] {
        let chat = Chat()
        (chat.session.pace.inputGap, chat.session.pace.inputDeadline) = (0.05, 0.4)
        _ = await chat.live()
        if hears { chat.audio.hear(quiet(20)) }
        await until { chat.session.state == .ended(.audioFailed(.noInput)) }
        #expect(chat.models.count == 1)
    }
}

@MainActor @Test func aGapInTheInputIsFilledWithSilence() async {
    let chat = await Chat().live()
    chat.session.pace.inputGap = 0.05
    let start = ContinuousClock.now
    chat.audio.hear(tone(20))
    await until { chat.model.audio.withLock { $0.count } >= 600 * 48 }
    #expect(ContinuousClock.now - start >= .milliseconds(500))
    await until {
        chat.audio.hear(quiet(20))
        return chat.traces.contains(.inputReturned)
    }
    #expect(chat.traces.count { $0 == .inputLost } >= 1 && chat.session.state == .live && chat.models.count == 1)
    await chat.stopped()
}

@Test func audioThatTheSocketDoesNotTakeIsALoss() async {
    let model = GPTLive(key: "k")
    model.handle(Data(#"{"type":"session.started","session":{"id":"s"}}"#.utf8))
    for _ in 0..<6 { model.send(audio: quiet(1000)) }
    var ends: [VoiceModelEnd] = []
    for await event in model.events { if case .closed(let end, _, _) = event { ends.append(end) } }
    #expect(ends == [.lost(VoiceCode("stalled"))])
}

@Test func anAppendIsCutAtTheModelsLimit() {
    #expect(GPTLive.cut(String(repeating: "a", count: 1400)).utf8.count == 1400)
    #expect(GPTLive.cut(String(repeating: "é", count: 1000)) == String(repeating: "é", count: 700) + "…")
}

/// Plays and hears in steps of 20 ms. The user's speech has the short
/// pauses of a voice. It returns the milliseconds at which output was admitted.
private func run(_ floor: inout Floor, _ steps: [(ms: Int, user: Bool, voice: Bool)]) -> [Int] {
    var (time, admitted): (Int, [Int]) = (0, [])
    for step in steps {
        for _ in 0..<step.ms / 20 {
            let at = Double(time) / 1000
            _ = floor.hear(step.user && time % 200 != 160 ? tone(20) : quiet(20), at: at, real: true)
            let output = step.voice ? tone(20) : quiet(20)
            if floor.admits(output, at: at + 0.02) {
                _ = floor.play(output, at: at + 0.02, latency: 0)
                if step.voice { admitted.append(time) }
            }
            time += 20
        }
    }
    return admitted
}

@Test func anOldAnswerStaysUnheardAfterAShortStop() {
    var floor = Floor()
    let heard = run(&floor, [(400, false, true), (300, true, true), (1500, false, true), (300, false, false), (200, false, true)])
    // The interruption needs 120 ms of speech; the new answer is heard at once.
    #expect(heard == Array(stride(from: 0, to: 500, by: 20)) + stride(from: 2500, to: 2700, by: 20))
}

@Test func aPauseInTheOldAnswerDoesNotOpenTheGate() {
    var floor = Floor()
    let heard = run(&floor, [(400, false, true), (300, true, true), (200, false, true), (300, false, false), (600, false, true), (300, false, false), (200, false, true)])
    #expect(heard.first { $0 >= 500 } == 2100)
}

@Test func theGateOpensAfterTheYieldTimeWithoutQuietOutput() {
    var floor = Floor()
    let heard = run(&floor, [(400, false, true), (300, true, true), (3000, false, true)])
    #expect(heard.first { $0 >= 500 } == 2880)
}

@Test func theGateStaysClosedWhileTheUserSpeaks() {
    var floor = Floor()
    let heard = run(&floor, [(400, false, true), (4000, true, false), (1500, false, true)])
    // The output goes on, so it opens 1 s after the user's end at 4400.
    #expect(heard.first { $0 >= 500 } == 5380)
}

@Test func aLongInterruptionEndsInNoFragment() {
    var floor = Floor()
    let heard = run(&floor, [(400, false, true), (4000, true, false), (60, false, false), (500, false, true), (300, false, false), (1000, false, true)])
    #expect(heard.filter { $0 >= 500 } == Array(stride(from: 5260, to: 6260, by: 20)))
}

@Test func aSteadyNoiseIsNotSpeechButTheTalkOverItIs() {
    var floor = Floor()
    let noise = 0.0447
    func hear(_ ms: ClosedRange<Int>, _ amplitude: (Int) -> Double) {
        for time in stride(from: ms.lowerBound, to: ms.upperBound, by: 20) {
            _ = floor.hear(tone(20, amplitude(time)), at: Double(time) / 1000, real: true)
        }
    }
    hear(0...1000) { _ in noise }
    #expect(floor.user.stretch != nil)
    hear(1000...4000) { _ in noise }
    #expect(floor.user.stretch == nil)
    hear(4000...9000) { $0 % 200 < 160 ? 0.5 : noise }
    #expect(floor.user.stretch.map { ms($0.start) } == 4000)
}

@Test func aStretchThatEndedLongBeforeAWordDidNotBeginIt() {
    var floor = Floor()
    _ = run(&floor, [(1000, false, false), (400, true, false), (4000, false, false)])
    #expect(floor.utteranceStart(stampMs: 1800) == 1000)
    #expect(floor.utteranceStart(stampMs: 900) == 900)
    #expect(floor.utteranceStart(stampMs: 5000) == 5000)
}

/// The microphone's rate, buffer size and channels can all change under the tap.
@Test func microphoneAudioBecomesPCM16At24kHz() throws {
    let converter = InputConverter()
    for (rate, channels, interleaved, frames) in [(48000.0, 3, false, 4800), (48000, 3, false, 9600), (16000, 1, false, 1600), (44100, 2, true, 4410)] {
        let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, interleaved: interleaved,
                                   channelLayout: AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | UInt32(channels))!)
        var pcm = Data()
        for chunk in 0..<Int(rate) / frames {
            let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: .init(frames)))
            buffer.frameLength = .init(frames)
            for i in 0..<frames {
                buffer.floatChannelData![0][i * buffer.stride] = 0.5 * sin(2 * .pi * 440 * Float(chunk * frames + i) / Float(rate))
                for other in 1..<max(channels, 1) { buffer.floatChannelData![other][i * buffer.stride] = 1 }
            }
            pcm += converter.convert(buffer) ?? Data()
        }
        let samples = pcm.withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) }
        // The converter keeps up to 30 ms for its next call, and rings before the first sound.
        #expect((23200...24000).contains(samples.count))
        let steady = samples.dropFirst(1200)
        let crossings = zip(steady, steady.dropFirst()).count { $0 < 0 && $1 >= 0 }
        #expect(abs(crossings - steady.count * 440 / 24000) <= 2)
        #expect(abs(Int(samples.max() ?? 0) - 16384) < 400)
    }
}

@Test func restartsThatDoNotLastEnd() {
    var recovery = Recovery()
    recovery.started(at: 0)
    var (now, restarts) = (100.0, 0)
    while recovery.goesOn(at: now), restarts < 100 {
        restarts += 1
        now += 1
        recovery.started(at: now)
        now += 1
    }
    #expect(restarts == 3)
    recovery.started(at: 200)
    let answers = [203, 208, 209].map { recovery.goesOn(at: $0) }
    #expect(answers == [true, true, false], "a start that lasted begins a new count, and failed tries have the same bound")
}

@Test func anAudioFailureIsLoggedWithItsCodeAndBothSides() {
    let error = NSError(domain: "com.apple.coreaudio.avfaudio", code: -10875, userInfo: [NSLocalizedDescriptionKey: "Andre's AirPods"])
    let trace = "\(VoiceTrace.audioFailed(.system(VoiceSystemError(error, formats))))"
    #expect(trace.contains("com.apple.coreaudio.avfaudio -10875, in 48000 Hz 1 ch, out 44100 Hz 2 ch"))
    #expect(!trace.contains("AirPods"))
}
