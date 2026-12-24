import Foundation
import Observation
import Synchronization

/// Text of a request's handler, for the model.
public enum VoiceUpdate: Sendable, Equatable {
    /// Spoken, in the model's words.
    case say(String)
    /// Known to the model, not spoken.
    case note(String)
}

/// Why a voice chat ended.
public enum VoiceEnd: Sendable, Equatable {
    case stopped, microphoneDenied, noKey, keyRefused
    case refused(VoiceRefusal)
    case audioFailed(VoiceAudioFailure)
}

public enum VoiceRefusal: Sendable, Equatable {
    /// A safety filter.
    case content
    /// A rate limit that did not end.
    case throttled
    case http(Int)
    case server(String)
}

/// One voice chat: its model sessions, its audio and its requests.
@MainActor @Observable
public final class VoiceSession {
    /// What the user is looking at: the context of the talk and the handler
    /// of the work that is requested meanwhile.
    public struct Focus: Sendable {
        /// The stream's end is the end of the request; a throw is its failure
        /// and is spoken. It is cancelled when the user stops listening
        /// or stops the chat, and never for another request.
        public typealias Handler = @Sendable (String) -> AsyncThrowingStream<VoiceUpdate, Error>

        /// The same id means the same handler, only with newer context.
        public let id: String
        /// How the model names the handler, for example "the review agent".
        public let label: String
        /// Plain sentences, the most important first: GPT-Live gets about
        /// 1000 bytes of it, and needs 1 to 3 seconds to take them in.
        /// Nil while it is not known: the model is told when it is.
        public let context: String?
        /// While false the model gets silence.
        public let isHeard: Bool
        let request: Handler

        public init(id: String, label: String, context: String?, isHeard: Bool = true, request: @escaping Handler) {
            (self.id, self.label, self.context, self.isHeard, self.request) = (id, label, context, isHeard, request)
        }
    }

    public enum State: Sendable, Equatable {
        case idle
        case connecting(Connecting)
        case live, paused, closing
        case ended(VoiceEnd)
    }

    public enum Connecting: Sendable { case first, afterLoss, afterExpiry, afterPause }

    public enum Speaking: Sendable { case nobody, user, voice, both }

    public struct Running: Identifiable, Sendable {
        public let id: Int
        public let focus: Focus
        /// The exact text that was sent.
        public let text: String
        let since: Double
        let delegation: Delegation
    }

    /// The model's id of a request. Only its own model session knows it.
    struct Delegation {
        let id: String
        let session: Int
    }

    struct Pace {
        var backoff = 1.0
        var maxBackoff = 30.0
        var healthy = 60.0
        var context = 2.0
        var settle = 0.3
        var inputGap = 0.5
        var inputDeadline = 10.0
        var problem = 5.0
    }

    private enum Wish: Equatable { case running, paused, stopped(VoiceEnd) }
    enum Key { case unread, asked(isStale: Bool), read(String?) }
    private enum AudioState { case off, starting, stopping, on }

    struct Spoken {
        var caption: Caption
        let session: Int
        var endMs: Int
        /// Of a user's caption: what had the focus at its first word.
        let focus: Focus?
        /// Of a user's caption: the words that no request has taken.
        var pending: String
        /// Of a voice's caption: the user spoke before its end.
        var interrupted = false

        static func hasWords(_ text: String) -> Bool { text.contains { $0.isLetter || $0.isNumber } }
    }

    private typealias Result = (running: Running, update: VoiceUpdate)

    public private(set) var state = State.idle
    public private(set) var speaking = Speaking.nobody
    /// The latest ones, at least the last of each speaker.
    public var captions: [Caption] { spoken.map(\.caption) }
    private var spoken: [Spoken] = []
    public private(set) var running: [Running] = []
    /// Live seconds of all model sessions of this chat.
    public private(set) var elapsed = 0
    /// The last error that the model reported while live, until the user has
    /// gone on without a new one.
    public var problem: String? { reported?.text }
    private var reported: (text: String, at: Double)?
    public var muted = false { didSet { line.deaf(isDeaf) } }
    private var isDeaf: Bool { muted || !focus.isHeard }
    /// Can change at any time. A sentence belongs to the focus at its start;
    /// a running request keeps its handler, and its updates are still spoken.
    public var focus: Focus {
        didSet {
            if focus.isHeard != oldValue.isHeard {
                if focus.isHeard { line.skip(before: now) }
                line.deaf(isDeaf)
            }
            refocus()
        }
    }
    /// Of now. Nothing tells when they change: a view that shows them asks.
    public var levels: VoiceLevels { line.levels(at: now) }
    @ObservationIgnored public var trace: @MainActor (VoiceTrace) -> Void = { _ in }
    @ObservationIgnored var pace = Pace()

    @ObservationIgnored private let audio: any VoiceAudio
    @ObservationIgnored private let readKey: @Sendable () async -> String?
    @ObservationIgnored private(set) var key = Key.unread
    @ObservationIgnored private let makeModel: @MainActor (String) -> any VoiceModel
    @ObservationIgnored private let line: Line
    @ObservationIgnored private var wish: Wish?
    @ObservationIgnored private var audioState = AudioState.off
    @ObservationIgnored private(set) var resting: CheckedContinuation<Void, Never>?
    /// The model session that the wish still wants.
    @ObservationIgnored private var model: (any VoiceModel)?
    @ObservationIgnored private var session = 0
    @ObservationIgnored private var liveSince: Double?
    @ObservationIgnored private var livedBefore = 0.0
    @ObservationIgnored private var work: [Int: Task<Void, Never>] = [:]
    @ObservationIgnored private var requests = 0
    @ObservationIgnored private var captionID = 0
    @ObservationIgnored private var held: [Result] = []
    /// Spoken updates that no complete stretch of output has followed.
    @ObservationIgnored private var unheard: [(result: Result, at: Double)] = []
    /// The focus from each millisecond of the session's input on.
    @ObservationIgnored private var focusLog: [(ms: Double, focus: Focus)] = []
    @ObservationIgnored private var context: String
    @ObservationIgnored private var sentContext: (text: String, at: Double)?
    @ObservationIgnored private var takenAt: Double?
    @ObservationIgnored private var lastFragment: Double?
    @ObservationIgnored private var resultAt: Double?
    @ObservationIgnored private var repliedAt: Double?
    /// When output last had no player.
    @ObservationIgnored private var lostAt: Double?
    @ObservationIgnored private var inputLost = false

    /// `key` is called once until `forgetKey`, because it can ask the user.
    public init(focus: Focus, audio: any VoiceAudio, key: @escaping @Sendable () async -> String?, model: @escaping @MainActor (String) -> any VoiceModel) {
        self.focus = focus
        context = Self.context(of: focus)
        self.audio = audio
        readKey = key
        self.makeModel = model
        line = Line(audio)
        line.deaf(isDeaf)
    }

    // MARK: - The user's wish

    public func start() {
        guard wish == nil else { return }
        (wish, state) = (.running, .connecting(.first))
        Task { await converge() }
    }

    public func stop() { finish(.stopped) }

    /// Closes the model and the audio. The requests go on.
    public func pause() {
        guard wish == .running else { return }
        (wish, state) = (.paused, .paused)
        release()
    }

    public func resume() {
        guard wish == .paused else { return }
        (wish, state) = (.running, .connecting(.afterPause))
        wake()
    }

    /// The next model session asks for the key again. The present one goes on.
    public func forgetKey() {
        if case .asked = key { key = .asked(isStale: true) } else { key = .unread }
        wake()
    }

    /// Closes the stream of the request, which does not take it back.
    public func cancel(_ id: Running.ID) {
        held.removeAll { $0.running.id == id }
        unheard.removeAll { $0.result.running.id == id }
        guard let done = running.first(where: { $0.id == id }) else { return }
        ended(id, .cancelled)
        deliver(.note("The user stopped listening to this request. The work can go on, but no result will come."), of: done)
    }

    /// Stops the voice until the user speaks or a result comes.
    public func silence() {
        guard state == .live else { return }
        let changes = line.floor { $0.silence(at: now) }
        trace(.dropped(ms: ms(audio.drop()), .silenced))
        voiceChanged(changes)
    }

    private var end: VoiceEnd? { if case .stopped(let end) = wish { end } else { nil } }

    private func finish(_ reason: VoiceEnd) {
        guard wish != nil, end == nil else { return }
        (wish, state) = (.stopped(reason), .closing)
        running.forEach { ended($0.id, .stopped) }
        work.values.forEach { $0.cancel() }
        work = [:]
        release()
    }

    private func release() {
        holdUnheard()
        switch audioState {
        case .on: audioOff()
        case .starting:
            audio.stop()
            audioState = .stopping
        case .stopping, .off: break
        }
        line.model(nil)
        model?.close()
        model = nil
        wake()
    }

    private func audioOff() {
        audio.stop()
        audioState = .off
        voiceChanged(line.floor { floor in
            defer { floor = Floor() }
            return floor.silence(at: now)
        })
        speaking = .nobody
    }

    // MARK: - The loop

    private func converge() async {
        var cause = Connecting.first
        var (failures, throttles) = (0, 0)
        while end == nil {
            if wish == .paused {
                await rest(nil)
                (cause, failures) = (.afterPause, 0)
                continue
            }
            state = .connecting(cause)
            // Before the microphone, which must not be on during a question. A
            // stop does not wait for the answer.
            guard case .read(let key) = self.key else {
                if case .unread = self.key {
                    self.key = .asked(isStale: false)
                    Task { [weak self, readKey] in
                        let key = await readKey()
                        guard let self else { return }
                        self.key = if case .asked(isStale: true) = self.key { .unread } else { .read(key) }
                        wake()
                    }
                }
                await rest(nil)
                continue
            }
            guard let key else {
                finish(.noKey)
                continue
            }
            // Before the connection: a permission question must not cost money.
            if audioState == .off {
                await audioOn()
                continue
            }
            if failures > 1 {
                await rest(min(pace.maxBackoff, pace.backoff * pow(2, Double(failures - 2))))
                // A pause and a resume can both come before this continues.
                guard wish == .running, audioState == .on else {
                    (cause, failures) = (.afterPause, 0)
                    continue
                }
                guard case .read = self.key else {
                    (failures, throttles) = (0, 0)
                    continue
                }
            }
            let model = makeModel(key)
            let (modelEnd, text, healthy) = await talk(model)
            if self.model == nil {
                (cause, failures) = (.afterPause, 0)
                continue
            }
            self.model = nil
            line.model(nil)
            failures = healthy ? 1 : failures + 1
            if case .throttled = modelEnd { throttles += 1 } else { throttles = 0 }
            let isReplaced = if case .read = self.key { false } else { true }
            switch modelEnd {
            case .keyRefused where isReplaced, .refused where isReplaced, .throttled where isReplaced: (cause, failures, throttles) = (.afterLoss, 0, 0)
            case .expired: cause = .afterExpiry
            case .throttled where throttles == 3: finish(.refused(.throttled))
            case .requested, .lost, .throttled: cause = .afterLoss
            case .keyRefused: finish(.keyRefused)
            case .content: finish(.refused(.content))
            case .httpRefused(let status): finish(.refused(.http(status)))
            case .refused(let code): finish(.refused(.server(text ?? code.description)))
            }
        }
        if audioState == .on { audioOff() }
        if let end { state = .ended(end) }
    }

    private func audioOn() async {
        audioState = .starting
        do throws(VoiceAudioError) {
            try await audio.start(
                input: { [line, weak self] pcm in
                    let heard = line.hear(pcm, at: ProcessInfo.processInfo.systemUptime)
                    if heard.interruption != nil || !heard.traces.isEmpty { Task { @MainActor in self?.handle(heard) } }
                },
                report: { [weak self] event in Task { @MainActor in self?.handle(event) } })
            guard audioState == .starting else {
                audio.stop()
                return audioState = .off
            }
            audioState = .on
            line.started(at: now)
        } catch {
            defer { audioState = .off }
            guard audioState == .starting else { return }
            switch error {
            case .microphoneDenied:
                trace(.microphoneDenied)
                finish(.microphoneDenied)
            case .stopped: break
            case .failed(let failure):
                trace(.audioFailed(failure))
                finish(.audioFailed(failure))
            }
        }
    }

    private func talk(_ model: any VoiceModel) async -> (VoiceModelEnd, text: String?, healthy: Bool) {
        self.model = model
        session += 1
        let opened = now
        var ticker: Task<Void, Never>?
        (sentContext, focusLog) = ((context, now), [(0, focus)])
        model.start(context: context + openRequests, history: captions.suffix(6).map { caption in
            var caption = caption
            caption.text = String(caption.text.suffix(400))
            return caption
        })
        var result: (VoiceModelEnd, String?) = (.lost(VoiceCode("no_end")), nil)
        for await event in model.events {
            switch event {
            case .closed(let end, let text, let seconds):
                trace(.sessionEnded(end, liveMs: ms(liveSince.map { now - $0 } ?? 0), billedSeconds: seconds))
                result = (end, text)
            // `self.model` is nil once the wish has closed this session.
            case .started(let id) where self.model != nil:
                trace(.sessionStarted(id, ms: ms(now - opened)))
                liveSince = now
                ticker = Task { [weak self] in
                    while !Task.isCancelled {
                        try? await Task.sleep(for: .milliseconds(100))
                        self?.tick()
                    }
                }
                line.model(model)
                focusLog = [(0, focus)]
                reported = nil
                state = .live
                offerContext()
                let waiting = held
                held = []
                waiting.forEach { deliver($0.update, of: $0.running) }
            case .audio(let pcm) where self.model != nil: play(pcm)
            case .caption(let speaker, let text, let start, let end) where self.model != nil:
                trace(.caption(speaker, startMs: start, endMs: end, characters: text.count))
                add(speaker, text, start, end)
            case .delegate(let id) where self.model != nil: delegate(id)
            case .problem(let text, let code):
                trace(.problem(code))
                // A close fails the appends that are still pending.
                if self.model != nil { reported = (text, now) }
            default: break
            }
        }
        ticker?.cancel()
        holdUnheard()
        let lived = liveSince.map { now - $0 } ?? 0
        livedBefore += lived
        liveSince = nil
        return (result.0, result.1, lived >= pace.healthy)
    }

    private func rest(_ seconds: Double?) async {
        let timer = seconds.map { seconds in
            Task {
                try? await Task.sleep(for: .seconds(seconds))
                if !Task.isCancelled { wake() }
            }
        }
        await withCheckedContinuation { resting = $0 }
        timer?.cancel()
    }

    private func wake() {
        resting?.resume()
        resting = nil
    }

    // MARK: - Audio

    private func handle(_ event: VoiceAudioEvent) {
        switch event {
        case .changed(let change):
            trace(.audio(change))
            if case .restarted = change { sayAgain() }
        case .playbackLost:
            lostAt = now
            voiceChanged(line.floor { $0.cutVoice(at: now) }, heard: false)
        case .failed(let failure):
            guard audioState == .on else { return }
            trace(.audioFailed(failure))
            finish(.audioFailed(failure))
        }
    }

    private func handle(_ heard: Heard) {
        heard.traces.forEach(trace)
        guard let cut = heard.interruption else { return }
        if let last = spoken.lastIndex(where: { $0.caption.speaker == .voice }) { spoken[last].interrupted = true }
        trace(.interrupted(ms: cut.ms, inputDBFS: cut.dBFS))
        trace(.dropped(ms: ms(heard.dropped), .userSpoke))
        voiceChanged(cut.voice)
    }

    private func tick() {
        guard state == .live, let liveSince else { return }
        let seconds = Int(livedBefore + now - liveSince)
        if elapsed != seconds { elapsed = seconds }
        offerContext()
        let (changes, talking) = line.floor { floor in
            (floor.settle(at: now), (user: floor.user.stretch != nil, voice: floor.voice.stretch.map { $0.start <= now } == true))
        }
        voiceChanged(changes)
        let speaking: Speaking = switch talking {
        case (true, true): .both
        case (true, false): .user
        case (false, true): .voice
        case (false, false): .nobody
        }
        if self.speaking != speaking { self.speaking = speaking }
        // Without input the server ends a session after 30 s, and its clock stops.
        let gap = line.fill(after: pace.inputGap)
        if inputLost != (gap != nil) {
            inputLost = gap != nil
            trace(inputLost ? .inputLost : .inputReturned)
        }
        if let gap, gap >= pace.inputDeadline {
            trace(.audioFailed(.noInput))
            finish(.audioFailed(.noInput))
        }
    }

    private func play(_ pcm: Data) {
        guard line.floor({ $0.admits(pcm, at: now) }) else { return }
        guard let (ahead, latency) = audio.play(pcm) else {
            var windows = PCM.Windows()
            if windows.add(pcm).contains(where: { Threshold().isSound($0.square) }) { lostAt = now }
            return
        }
        let at = now + ahead + latency
        guard let changes = line.floor({ $0.gate == .open ? $0.play(pcm, at: at, latency: latency) : nil }) else {
            // The user began to speak between the two looks at the gate.
            _ = audio.drop()
            return
        }
        voiceChanged(changes)
    }

    private func voiceChanged(_ changes: [Speech.Change], heard: Bool = true) {
        for change in changes {
            switch change {
            case .began(let stretch):
                trace(.outputStarted(inMs: ms(stretch.start - now)))
                if let lastWord = line.floor({ $0.lastWord }), Self.is(lastWord, after: repliedAt), lastWord < stretch.start { trace(.reply(ms: ms(stretch.start - lastWord))) }
                repliedAt = stretch.start
                if let given = resultAt { trace(.result(ms: ms(stretch.start - given))) }
                resultAt = nil
            case .ended(let stretch):
                if heard { unheard.removeAll { $0.at < stretch.start } }
                trace(.outputEnded(ms: ms(stretch.end - stretch.start), dBFS: stretch.level.dBFS))
            }
        }
    }

    // MARK: - Focus

    private func refocus() {
        context = Self.context(of: focus)
        let ms = line.floor { $0.inputMs }
        if focusLog.last?.focus.id == focus.id { focusLog[focusLog.count - 1].focus = focus }
        else { focusLog = focusLog.suffix(49) + [(ms, focus)] }
        offerContext()
    }

    /// Appends the present context. While it cannot, each tick tries again.
    private func offerContext() {
        guard state == .live, let model, focus.context != nil else { return }
        if let sentContext, sentContext.text == context || now < sentContext.at + pace.context { return }
        guard !sentenceIsOpen else { return }
        sentContext = (context, now)
        model.deliver(context, for: nil, aloud: false)
    }

    /// The model would answer a sentence with a context that came during it.
    private var sentenceIsOpen: Bool {
        let (speaks, lastWord) = line.floor { ($0.user.stretch != nil, $0.lastWord) }
        guard !speaks, let lastWord else { return speaks }
        return Self.is(lastWord, after: takenAt) && Self.is(lastWord, after: repliedAt) && now < lastWord + Floor.yield
    }

    private static func `is`(_ time: Double, after other: Double?) -> Bool { other.map { time > $0 } ?? true }

    /// After a renewal the model would ask for the open requests again.
    private var openRequests: String {
        guard !running.isEmpty else { return "" }
        return "\nThese requests are already sent and still running. Do not request them again, and do not speak until the user speaks or a result arrives:\n"
            + running.suffix(5).map { "- " + $0.text.prefix(200) }.joined(separator: "\n")
    }

    private static func context(of focus: Focus) -> String {
        """
        Focus update. Every earlier focus update is no longer current. \
        This is silent background information. Do not speak about it now.
        In focus is now \(focus.label). What the user sees now: \(focus.context ?? "not known yet.")
        """
    }

    // MARK: - Captions and requests

    /// Both sides can speak at once, so each grows its own last caption.
    private func add(_ speaker: Caption.Speaker, _ text: String, _ startMs: Int, _ endMs: Int) {
        var focus: Focus?
        if speaker == .user {
            lastFragment = now
            let start = line.floor { $0.utteranceStart(stampMs: startMs) }
            focus = (focusLog.last { $0.ms <= Double(start) } ?? focusLog.first)?.focus
        }
        if let last = spoken.lastIndex(where: { $0.caption.speaker == speaker }), spoken[last].session == session,
           startMs - spoken[last].endMs < 1500, !beginsAnew(after: last, focus) {
            spoken[last].caption.text += text
            spoken[last].endMs = max(spoken[last].endMs, endMs)
            if speaker == .user { spoken[last].pending += text }
        } else if Spoken.hasWords(text) {
            captionID += 1
            spoken.append(Spoken(caption: Caption(id: captionID, speaker: speaker, text: text), session: session,
                                 endMs: endMs, focus: focus, pending: speaker == .user ? text : ""))
            if speaker == .user {
                if let reported, now - reported.at >= pace.problem { self.reported = nil }
                let reached = Self.request(spoken)
                for index in spoken.indices where !reached.contains(index) { spoken[index].pending = "" }
            }
            let latest = Set(spoken.suffix(6).map(\.caption.id) + [.user, .voice].compactMap { speaker in spoken.last { $0.caption.speaker == speaker }?.caption.id })
            // The replies after a pending utterance decide whether it is still wanted.
            let oldest = spoken.first { !$0.pending.isEmpty }?.caption.id ?? captionID
            spoken.removeAll { $0.caption.id < oldest && !latest.contains($0.caption.id) }
        }
    }

    /// Whether a fragment begins a new utterance, although it follows at once.
    /// In the middle of a sentence it goes on with the last one.
    private func beginsAnew(after index: Int, _ focus: Focus?) -> Bool {
        let last = spoken[index]
        let ended = last.caption.text.last { !$0.isWhitespace }.map(".?!。？！".contains) == true
        return switch last.caption.speaker {
        case .user: last.focus?.id != focus?.id && (last.pending.isEmpty || ended)
        case .voice: ended && spoken[index...].contains { $0.caption.speaker == .user }
        }
    }

    /// The utterances of the next request: the last one, and those before it
    /// that the voice has not answered. A question of the voice, or a reply
    /// that the user interrupted, is no answer.
    static func request(_ spoken: [Spoken]) -> [Int] {
        guard let last = spoken.lastIndex(where: { Spoken.hasWords($0.pending) }) else { return [] }
        var (run, reply) = ([last], Spoken?.none)
        for index in spoken[..<last].indices.reversed() {
            let item = spoken[index]
            switch item.caption.speaker {
            case .voice: reply = reply ?? item
            case .user:
                let answered = reply.map { !$0.interrupted && !asks($0.caption.text) } == true
                guard Spoken.hasWords(item.pending), item.focus?.id == spoken[last].focus?.id, !answered else { return run }
                run.insert(index, at: 0)
                reply = nil
            }
        }
        return run
    }

    private static func asks(_ text: String) -> Bool {
        text.last { !$0.isWhitespace && !"\"'”’»」』".contains($0) }.map("?？".contains) == true
    }

    private func delegate(_ delegation: String) {
        let (id, delegation, since) = (requests, Delegation(id: delegation, session: session), now)
        requests += 1
        work[id] = Task {
            await transcriptSettles()
            guard !Task.isCancelled else { return }
            guard let (focus, text) = takeRequest() else {
                trace(.delegationWithoutWords)
                work[id] = nil
                if delegation.session == session {
                    model?.deliver("No words of the user came with this request, so nothing was sent. No result will come.", for: delegation.id, aloud: false)
                }
                return
            }
            trace(.requestStarted(request: id, characters: text.count, ms: ms(now - since)))
            running.append(Running(id: id, focus: focus, text: text, since: now, delegation: delegation))
            do {
                for try await update in focus.request(text) { report(update, id) }
                ended(id, .finished)
            } catch {
                report(.say("The request failed: \(error.localizedDescription)"), id)
                ended(id, .failed)
            }
        }
    }

    private func report(_ update: VoiceUpdate, _ id: Int) {
        if let running = running.first(where: { $0.id == id }) { deliver(update, of: running) }
    }

    private func deliver(_ update: VoiceUpdate, of running: Running) {
        guard state == .live, let model else {
            held.append((running, update))
            // Old notes are out of date; every spoken update stays.
            let notes = held.indices.filter { if case .note = held[$0].update { held[$0].running.id == running.id } else { false } }
            if notes.count > 3 { held.remove(at: notes[0]) }
            return
        }
        let delegation = running.delegation.session == session ? running.delegation.id : nil
        let source = delegation != nil && running.focus.id == focus.id ? "" : "This comes from \(running.focus.label). "
        switch update {
        case .say(let text):
            unheard.append(((running, update), now))
            line.floor { $0.speakAgain() }
            // Over running speech the start of the result cannot be heard.
            resultAt = line.floor { $0.voice.stretch } == nil ? now : nil
            let begin = source.isEmpty ? "" : "\(source)Begin with the words: \(running.focus.label) says. "
            model.deliver(begin + text, for: delegation, aloud: true)
        case .note(let text): model.deliver(source + text, for: delegation, aloud: false)
        }
    }

    /// The model does not know that nobody heard it.
    private func sayAgain() {
        guard let lostAt else { return }
        self.lostAt = nil
        let lost = unheard.filter { $0.at < lostAt }
        unheard.removeAll { $0.at < lostAt }
        lost.forEach { deliver($0.result.update, of: $0.result.running) }
    }

    /// A result can be spoken twice, but not lost with its session.
    private func holdUnheard() {
        held = unheard.map(\.result) + held
        unheard = []
    }

    private func ended(_ id: Int, _ end: VoiceTrace.RequestEnd) {
        work.removeValue(forKey: id)?.cancel()
        guard let index = running.firstIndex(where: { $0.id == id }) else { return }
        trace(.requestEnded(request: id, end, ms: ms(now - running.remove(at: index).since)))
    }

    /// The delegation event can overtake the last words of the transcript.
    private func transcriptSettles() async {
        let limit = now + pace.settle * 5
        while now < limit, lastFragment.map({ now - $0 < pace.settle }) == true || !spoken.contains(where: { Spoken.hasWords($0.pending) }) {
            try? await Task.sleep(for: .seconds(pace.settle / 6))
            if Task.isCancelled { return }
        }
    }

    /// The words that it leaves behind go to nobody.
    private func takeRequest() -> (Focus, String)? {
        let run = Self.request(spoken).map { spoken[$0] }
        for index in spoken.indices { spoken[index].pending = "" }
        takenAt = now
        guard let focus = run.last?.focus else { return nil }
        return (focus, run.map { $0.pending.trimmingCharacters(in: .whitespacesAndNewlines) }.joined(separator: "\n"))
    }

    private var now: Double { ProcessInfo.processInfo.systemUptime }
}

struct Heard: Sendable {
    let interruption: Floor.Interruption?
    let traces: [VoiceTrace]
    let dropped: Double
}

/// What the audio thread shares with the session.
final class Line: Sendable {
    private struct Shared {
        var floor = Floor()
        var model: (any VoiceModel)?
        var isDeaf = false
        /// Sound that was recorded before this is not sent.
        var opened = -Double.infinity
        /// When the last real input ended, and all input with the filled one.
        var heard = ProcessInfo.processInfo.systemUptime, filled = ProcessInfo.processInfo.systemUptime
    }

    /// A device and the converter give a sound this late.
    private static let lateness = 0.2

    private let shared = Mutex(Shared())
    private let audio: any VoiceAudio

    init(_ audio: any VoiceAudio) { self.audio = audio }

    func floor<T: Sendable>(_ body: (inout Floor) -> sending T) -> T { shared.withLock { body(&$0.floor) } }

    func deaf(_ isDeaf: Bool) {
        shared.withLock { state in
            state.isDeaf = isDeaf
            state.floor.forgetInput()
        }
    }

    func skip(before time: Double) { shared.withLock { $0.opened = time } }

    func levels(at time: Double) -> VoiceLevels { shared.withLock { $0.floor.levels(at: time, muted: $0.isDeaf) } }

    func started(at time: Double) { shared.withLock { ($0.heard, $0.filled) = (time, time) } }

    func model(_ model: (any VoiceModel)?) {
        shared.withLock { state in
            state.model = model
            guard model != nil else { return }
            state.floor.sessionStarted()
            state.filled = ProcessInfo.processInfo.systemUptime
        }
    }

    func hear(_ pcm: Data, at now: Double) -> Heard {
        let heard = shared.withLock { state in
            (state.heard, state.filled) = (now, now)
            let isSilent = state.isDeaf || now - PCM.seconds(pcm) - Self.lateness < state.opened
            return Self.pass(isSilent ? Data(count: pcm.count) : pcm, at: now, real: !isSilent, &state)
        }
        return Heard(interruption: heard.interruption, traces: heard.traces, dropped: heard.interruption == nil ? 0 : audio.drop())
    }

    /// Sends silence for the time without input; returns how long none came.
    func fill(after gap: Double) -> Double? {
        let now = ProcessInfo.processInfo.systemUptime
        return shared.withLock { state in
            guard now - state.heard > gap else { return nil }
            _ = Self.pass(PCM.silence(now - state.filled), at: now, real: false, &state)
            state.filled = now
            return now - state.heard
        }
    }

    private static func pass(_ pcm: Data, at end: Double, real: Bool, _ state: inout Shared) -> Floor.Heard {
        // `send` only queues, and under the lock the chunks keep their order.
        state.model?.send(audio: pcm)
        return state.floor.hear(pcm, at: end - PCM.seconds(pcm), real: real)
    }
}
