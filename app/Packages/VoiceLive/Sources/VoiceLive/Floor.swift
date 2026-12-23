import Foundation

/// Which windows of 20 ms are sound. Levels are mean squares.
struct Threshold {
    /// -40 dBFS.
    private static let least = 1e-4
    /// 10 dB.
    private static let aboveBackground = 10.0
    /// 3 s: natural speech has a quiet window sooner.
    private static let memory = 150

    /// A steady noise raises the threshold of a microphone.
    private var recent: [Double] = []

    mutating func learn(_ square: Double) { recent = recent.suffix(Self.memory - 1) + [square] }

    func isSound(_ square: Double) -> Bool {
        square > max(Self.least, recent.count < Self.memory ? 0 : (recent.min() ?? 0) * Self.aboveBackground)
    }
}

/// The latest stretch of sound in a stream.
struct Speech {
    /// The last windows that decide whether a stretch begins.
    private static let recent = 10

    struct Level {
        private var energy = 0.0
        private(set) var windows = 0
        var dBFS: Int { windows == 0 ? -120 : Int((10 * log10(max(energy / Double(windows), 1e-12))).rounded()) }
        mutating func add(_ square: Double) { energy += square; windows += 1 }
    }

    struct Stretch {
        var start: Double
        var end: Double
        var level = Level()
    }

    enum Change {
        case began(Stretch)
        case ended(Stretch)
    }

    /// How many of the recent windows must have sound for a stretch to begin.
    let needed: Int
    /// The quiet that ends a stretch.
    let gap: Double
    private(set) var stretch: Stretch?
    private var windows: [(start: Double, square: Double, sound: Bool)] = []

    init(needed: Int, gap: Double) { (self.needed, self.gap) = (needed, gap) }

    mutating func add(_ square: Double, sound: Bool, end: Double) -> [Change] {
        let start = end - PCM.Windows.seconds
        let changes = close(at: start)
        if stretch != nil {
            if sound {
                stretch?.end = end
                stretch?.level.add(square)
            }
            return changes
        }
        windows = windows.suffix(Self.recent - 1) + [(start, square, sound)]
        let sounding = windows.filter(\.sound)
        guard sound, sounding.count >= needed else { return changes }
        var began = Stretch(start: sounding[0].start, end: end)
        sounding.forEach { began.level.add($0.square) }
        (stretch, windows) = (began, [])
        return changes + [.began(began)]
    }

    /// Ends the stretch when `time` is past its gap.
    mutating func close(at time: Double) -> [Change] {
        guard let stretch, time - stretch.end >= gap - 1e-6 else { return [] }
        self.stretch = nil
        return [.ended(stretch)]
    }

    mutating func cut(at time: Double) -> [Change] {
        guard var stretch else { return [] }
        stretch.end = min(stretch.end, time)
        self.stretch = nil
        return [.ended(stretch)]
    }
}

/// The loudness of the last moments, the newest last, in dBFS from -60 to 0.
/// A sample keeps its value while it moves to the left.
public struct VoiceLevels: Sendable, Equatable {
    public let input, output: [Double]
    /// From `silence()` until the user speaks or a result comes.
    public let silenced: Bool

    public init(input: [Double], output: [Double], silenced: Bool) {
        (self.input, self.output, self.silenced) = (input, output, silenced)
    }
}

/// The windows behind `VoiceLevels`.
private struct Meter {
    static let samples = 4
    private static let windows = 4
    private static let seconds = Double(windows) * PCM.Windows.seconds
    static let flat = levels([])

    /// Whole samples of the input, on the grid of its own stream: its chunks
    /// come late and in lumps.
    private var input: [Double] = []
    private var part: [Double] = []
    private var inputEnd = -Double.infinity
    /// Each window of the output and the time of its middle, on the grid of the clock.
    private var output: [(time: Double, square: Double)] = []

    mutating func hear(_ square: Double, end: Double) {
        part.append(square)
        inputEnd = end
        guard part.count == Self.windows else { return }
        input = input.suffix(Self.samples - 1) + [part.reduce(0, +) / Double(Self.windows)]
        part = []
    }

    mutating func forgetInput() { (input, part) = ([], []) }

    mutating func play(_ square: Double, end: Double) { output.append((end - PCM.Windows.seconds / 2, square)) }

    mutating func cutOutput(at time: Double) { output.removeAll { $0.time > time } }

    /// Forgets what no question from `time` on can need.
    mutating func prune(at time: Double) {
        output.removeFirst(output.prefix { $0.time < time - Double(Self.samples + 1) * Self.seconds }.count)
    }

    func inputLevels(at time: Double) -> [Double] { time - inputEnd >= 0.5 ? Self.flat : Self.levels(input) }

    func outputLevels(at time: Double) -> [Double] {
        let end = Int(time / Self.seconds)
        var sums = Array(repeating: 0.0, count: Self.samples)
        for window in output {
            let index = Int(window.time / Self.seconds) - end + Self.samples
            if sums.indices.contains(index) { sums[index] += window.square / Double(Self.windows) }
        }
        return Self.levels(sums)
    }

    private static func levels(_ squares: [Double]) -> [Double] {
        Array(repeating: -60, count: samples - squares.count) + squares.map { min(0, 10 * log10(max($0, 1e-6))) }
    }
}

/// Who speaks, and whether the voice may be heard. Times are seconds of one
/// clock; `inputMs` counts the input of the model session.
struct Floor {
    /// The quiet after the user's speech, and in the output that yielded.
    static let quiet = 0.3
    /// The model needs up to 2.3 s to yield; after this its output is new.
    static let yield = 2.5
    /// No answer begins sooner after the user's last word; the old one can pause.
    static let answer = 0.8
    /// After `yield`, the gate opens in a pause of the output, or at the latest
    /// this long after the user's last word.
    static let pause = 0.1
    static let latest = 1.0
    /// The queue before the first sound, so that network jitter does not tear it.
    static let jitter = 0.06
    /// The model stamps a first word up to 1.6 s after its sound.
    private static let stampDelay = 1600.0

    enum Gate: Equatable {
        case open
        /// `quiet`: the seconds of quiet output until now.
        case interrupted(since: Double, quiet: Double)
        case silenced
    }

    struct Interruption {
        let ms: Int
        let dBFS: Int
        let voice: [Speech.Change]
    }

    struct Heard {
        var interruption: Interruption?
        var traces: [VoiceTrace] = []
    }

    private(set) var gate = Gate.open
    private(set) var user = Speech(needed: 6, gap: quiet)
    private(set) var voice = Speech(needed: 1, gap: 0.6)
    /// When the user last ended a stretch of speech.
    private(set) var lastWord: Double?
    private(set) var inputMs = 0.0
    private var threshold = Threshold()
    private var (input, played, discarded) = (PCM.Windows(), PCM.Windows(), PCM.Windows())
    /// In `inputMs`; no end while the user speaks.
    private var stretches: [(start: Double, end: Double?)] = []
    private var meter = Meter()
    private var overVoice = false
    /// When the player is done with what it got.
    private var playedUntil: Double?
    private var idle = (level: Speech.Level(), overVoice: false)
    private var idleReported: Double?

    mutating func sessionStarted() { (inputMs, stretches) = (0, []) }

    /// `time` is when the first sample was recorded. `real`: it comes from the
    /// microphone, and is not silence in its place.
    mutating func hear(_ pcm: Data, at time: Double, real: Bool) -> Heard {
        var heard = Heard()
        let (from, end) = (inputMs, time + PCM.seconds(pcm))
        inputMs += PCM.seconds(pcm) * 1000
        let audible = voice.stretch.map { time < $0.end + voice.gap } == true
        if idle.overVoice != audible { idle = (Speech.Level(), audible) }
        overVoice = overVoice || audible
        meter.prune(at: time)
        for window in input.add(pcm) {
            meter.hear(window.square, end: time + window.end)
            if real {
                threshold.learn(window.square)
                if user.stretch == nil { idle.level.add(window.square) }
            }
            for change in user.add(window.square, sound: threshold.isSound(window.square), end: time + window.end) {
                switch change {
                case .began(let stretch):
                    overVoice = audible
                    stretches = stretches.suffix(19) + [(from + (stretch.start - time) * 1000, nil)]
                    guard audible || gate == .silenced else { continue }
                    gate = .interrupted(since: stretch.start, quiet: 0)
                    guard audible else { continue }
                    heard.interruption = Interruption(ms: ms(end - stretch.start), dBFS: stretch.level.dBFS, voice: cutVoice(at: end))
                case .ended(let stretch):
                    lastWord = stretch.end
                    if !stretches.isEmpty { stretches[stretches.count - 1].end = from + (stretch.end - time) * 1000 }
                    heard.traces.append(.userSpeech(ms: ms(stretch.end - stretch.start), dBFS: stretch.level.dBFS, voiceAudible: overVoice))
                }
            }
        }
        if idle.level.windows >= 25, idleReported.map({ time - $0 >= 30 }) != false {
            heard.traces.append(.quietInput(dBFS: idle.level.dBFS, voiceAudible: audible))
            (idle.level, idleReported) = (Speech.Level(), time)
        }
        return heard
    }

    /// Where an utterance began whose first word has this stamp.
    func utteranceStart(stampMs: Int) -> Int {
        let stamp = Double(stampMs)
        guard let latest = stretches.last(where: { $0.start <= stamp }),
              latest.end.map({ $0 >= stamp - Self.stampDelay }) != false else { return stampMs }
        return Int(latest.start.rounded())
    }

    /// Whether to play this chunk of the voice's output.
    mutating func admits(_ pcm: Data, at time: Double) -> Bool {
        switch gate {
        case .open: return !isSpare(pcm, at: time)
        case .silenced: return false
        case .interrupted(let since, var quiet):
            var longest = quiet
            for window in discarded.add(pcm) {
                quiet = Threshold().isSound(window.square) ? 0 : quiet + PCM.Windows.seconds
                longest = max(longest, quiet)
            }
            let sinceWord = time - (lastWord ?? since)
            let yielded = longest >= Self.quiet - 1e-6 && sinceWord >= Self.answer
            let late = time - since >= Self.yield && (longest >= Self.pause - 1e-6 || sinceWord >= Self.latest)
            if user.stretch == nil, yielded || late { gate = .open; return true }
            gate = .interrupted(since: since, quiet: quiet)
            return false
        }
    }

    /// The server sends its silence at real-time pace, so what a burst has put
    /// in the queue would delay each later answer.
    private func isSpare(_ pcm: Data, at time: Double) -> Bool {
        // The next chunk comes when this one would be over.
        guard voice.stretch == nil, let playedUntil, playedUntil - time - PCM.seconds(pcm) >= Self.jitter - 1e-6 else { return false }
        // Measured: silence between answers is all zeros, a weak start of a word is not.
        return pcm.allSatisfy { $0 == 0 }
    }

    /// `time` is when the first sample is heard.
    mutating func play(_ pcm: Data, at time: Double, latency: Double) -> [Speech.Change] {
        playedUntil = time - latency + PCM.seconds(pcm)
        return played.add(pcm).flatMap {
            meter.play($0.square, end: time + $0.end)
            return voice.add($0.square, sound: Threshold().isSound($0.square), end: time + $0.end)
        }
    }

    mutating func forgetInput() { meter.forgetInput() }

    func levels(at time: Double, muted: Bool) -> VoiceLevels {
        VoiceLevels(input: muted ? Meter.flat : meter.inputLevels(at: time), output: meter.outputLevels(at: time), silenced: gate == .silenced)
    }

    mutating func settle(at time: Double) -> [Speech.Change] { voice.close(at: time) }

    mutating func cutVoice(at time: Double) -> [Speech.Change] {
        playedUntil = nil
        meter.cutOutput(at: time)
        return voice.cut(at: time)
    }

    mutating func silence(at time: Double) -> [Speech.Change] {
        gate = user.stretch == nil ? .silenced : .interrupted(since: time, quiet: 0)
        return cutVoice(at: time)
    }

    mutating func speakAgain() { if gate == .silenced { gate = .open } }
}
