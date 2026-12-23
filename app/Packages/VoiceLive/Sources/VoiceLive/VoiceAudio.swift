import AVFoundation
import Synchronization

/// Where a session gets its input audio and puts its output audio.
/// PCM16 little-endian, mono, 24 kHz in both directions.
public protocol VoiceAudio: Sendable {
    /// `input` gets chunks at real-time pace, free of the played sound.
    func start(input: @escaping @Sendable (Data) -> Void,
               report: @escaping @Sendable (VoiceAudioEvent) -> Void) async throws(VoiceAudioError)
    /// Queues audio. Returns the seconds of the queue before it and from the
    /// queue to the ear, or nil when nothing can be heard now.
    func play(_ pcm: Data) -> (ahead: Double, latency: Double)?
    /// Empties the queue at once and returns its seconds. It can be called
    /// from `input`.
    func drop() -> Double
    func stop()
}

public enum VoiceAudioError: Error, Equatable {
    case microphoneDenied
    /// `stop` came before the start was over.
    case stopped
    case failed(VoiceAudioFailure)
}

public enum VoiceAudioFailure: Error, Equatable {
    case noMicrophone, noSpeakers, unusableFormat
    /// The microphone is on, but no sound comes from it.
    case noInput
    /// The devices changed again after each restart.
    case unstable
    case system(VoiceSystemError)
}

public struct VoiceSystemError: Sendable, Equatable, CustomStringConvertible {
    public let domain: VoiceCode
    public let code: Int
    let formats: VoiceAudioFormats

    public init(_ error: any Error, _ formats: VoiceAudioFormats) {
        (domain, code, self.formats) = (VoiceCode((error as NSError).domain), (error as NSError).code, formats)
    }

    public var description: String { "\(domain) \(code), \(formats)" }
}

/// What the engine takes from the microphone and gives to the speakers.
public struct VoiceAudioFormats: Sendable, Equatable, CustomStringConvertible {
    public struct Side: Sendable, Equatable {
        let rate: Double
        let channels: UInt32
        public init(rate: Double, channels: UInt32) { (self.rate, self.channels) = (rate, channels) }
    }

    let input, output: Side
    public init(input: Side, output: Side) { (self.input, self.output) = (input, output) }

    public var description: String { "in \(Int(input.rate)) Hz \(input.channels) ch, out \(Int(output.rate)) Hz \(output.channels) ch" }
}

public enum VoiceAudioEvent: Sendable {
    case changed(VoiceAudioChange)
    /// The queued audio will not be heard.
    case playbackLost
    /// The audio stopped for good after a successful start.
    case failed(VoiceAudioFailure)
}

public enum VoiceAudioChange: Sendable, Equatable {
    case configuration, route, interruptionBegan, interruptionEnded, servicesReset
    case started(VoiceAudioFormats), restarted(VoiceAudioFormats)
    /// Of one try. Another can follow.
    case startFailed(VoiceAudioFailure)
}

/// The microphone and the speakers, with the system's echo cancellation.
public final class DeviceAudio: VoiceAudio, @unchecked Sendable {
    // All state below is used only on this queue, except `playback`.
    private let queue = DispatchQueue(label: "voicelive.audio")
    private var engine: AVAudioEngine?
    private var player = AVAudioPlayerNode()
    private var observers: [any NSObjectProtocol] = []
    private var input: (@Sendable (Data) -> Void)?
    private var report: (@Sendable (VoiceAudioEvent) -> Void)?
    private var recovery = Recovery()
    /// The count of stops. A start that began before the last one is over.
    private let stops = Mutex(0)
    private let playback = Mutex(Playback())

    private struct Playback {
        /// Of the running engine.
        var latency: Double?
        /// When the last queued sample is over.
        var end: Double?
    }

    private static let playFormat = AVAudioFormat(standardFormatWithSampleRate: PCM.rate, channels: 1)!
    private static let tries = 3, triesAgainAfter = 0.5

    public init() {}

    public func start(input: @escaping @Sendable (Data) -> Void,
                      report: @escaping @Sendable (VoiceAudioEvent) -> Void) async throws(VoiceAudioError) {
        let count = stops.withLock { $0 }
        guard await AVCaptureDevice.requestAccess(for: .audio) else { throw .microphoneDenied }
        await onQueue { [self] in
            guard count == stops.withLock({ $0 }) else { return }
            (self.input, self.report, recovery) = (input, report, Recovery())
            observe()
        }
        var tries = 1
        while let error = await onQueue({ [self] () -> VoiceAudioError? in
            guard count == stops.withLock({ $0 }) else { return .stopped }
            return engine == nil ? attempt(VoiceAudioChange.started).map(VoiceAudioError.failed) : nil
        }) {
            guard error != .stopped, tries < Self.tries else {
                stop()
                throw error
            }
            tries += 1
            try? await Task.sleep(for: .seconds(Self.triesAgainAfter))
        }
    }

    private func onQueue<T: Sendable>(_ body: @escaping @Sendable () -> T) async -> T {
        await withCheckedContinuation { done in queue.async { done.resume(returning: body()) } }
    }

    // Neither call waits for the queue: it can wait for the tap in `halt`, and
    // the tap calls `drop`. Under the lock the queue gets their work in order.
    public func play(_ pcm: Data) -> (ahead: Double, latency: Double)? {
        let now = ProcessInfo.processInfo.systemUptime
        return playback.withLock { state in
            guard let latency = state.latency else { return nil }
            let queued = state.end.flatMap { $0 < now ? nil : $0 }
            let start = queued ?? now + Floor.jitter
            state.end = start + PCM.seconds(pcm)
            queue.async { [self] in
                if queued == nil { schedule(PCM.silence(Floor.jitter)) }
                schedule(pcm)
            }
            return (start - now, latency)
        }
    }

    public func drop() -> Double {
        let now = ProcessInfo.processInfo.systemUptime
        return playback.withLock { state in
            let end = state.end ?? now
            state.end = nil
            queue.async { [self] in
                guard let engine, engine.isRunning else { return }
                player.stop()
                do { try resumePlayer() } catch { restart(after: 0) }
            }
            return max(0, end - now)
        }
    }

    public func stop() {
        stops.withLock { $0 += 1 }
        queue.async { [self] in teardown() }
    }

    // MARK: - On the queue

    private func attempt(_ change: (VoiceAudioFormats) -> VoiceAudioChange) -> VoiceAudioFailure? {
        do throws(VoiceAudioFailure) {
            let formats = try run()
            recovery.started(at: ProcessInfo.processInfo.systemUptime)
            report?(.changed(change(formats)))
            return nil
        } catch {
            halt()
            report?(.changed(.startFailed(error)))
            return error
        }
    }

    private func run() throws(VoiceAudioFailure) -> VoiceAudioFormats {
        let engine = AVAudioEngine()
        do {
            try run(engine)
            return Self.formats(engine)
        } catch let failure as VoiceAudioFailure { throw failure }
        catch { throw .system(VoiceSystemError(error, Self.formats(engine))) }
    }

    private static func formats(_ engine: AVAudioEngine) -> VoiceAudioFormats {
        .init(input: .init(engine.inputNode.outputFormat(forBus: 0)), output: .init(engine.outputNode.inputFormat(forBus: 0)))
    }

    private func run(_ engine: AVAudioEngine) throws {
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothHFP])
        try session.setActive(true)
        #endif
        // Without a usable device a later call can raise an exception (AVAudioEngine.h).
        guard VoiceAudioFormats.Side(engine.inputNode.inputFormat(forBus: 0)).isUsable else { throw VoiceAudioFailure.noMicrophone }
        guard VoiceAudioFormats.Side(engine.outputNode.outputFormat(forBus: 0)).isUsable else { throw VoiceAudioFailure.noSpeakers }
        let player = AVAudioPlayerNode()
        // One switch for both directions: the output becomes the echo reference.
        try engine.inputNode.setVoiceProcessingEnabled(true)
        engine.inputNode.voiceProcessingOtherAudioDuckingConfiguration =
            .init(enableAdvancedDucking: false, duckingLevel: .min)
        let format = engine.inputNode.outputFormat(forBus: 0)
        guard VoiceAudioFormats.Side(format).isUsable else { throw VoiceAudioFailure.noMicrophone }
        // Both sides of the voice-processing unit need one rate
        // (AVAudioIONode.h). Measured: 3 channels in and 2 out start.
        guard format.commonFormat == .pcmFormatFloat32, let input,
              let output = AVAudioFormat(standardFormatWithSampleRate: format.sampleRate, channels: 2)
        else { throw VoiceAudioFailure.unusableFormat }
        engine.attach(player)
        // The converter is used only by the tap, whose calls are serial.
        let converter = InputConverter()
        // iOS 26 has only the older calls; macOS 27 deprecates them.
        #if os(iOS)
        engine.connect(player, to: engine.mainMixerNode, format: Self.playFormat)
        engine.connect(engine.mainMixerNode, to: engine.outputNode, format: output)
        engine.inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { @Sendable buffer, _ in
            if let pcm = converter.convert(buffer) { input(pcm) }
        }
        #else
        try engine.connectNode(player, to: engine.mainMixerNode, format: Self.playFormat)
        try engine.connectNode(engine.mainMixerNode, to: engine.outputNode, format: output)
        try engine.inputNode.installAudioTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            if let pcm = converter.convert(AVAudioPCMBuffer(copying: buffer)) { input(pcm) }
        }
        #endif
        engine.prepare()
        try engine.start()
        self.engine = engine
        self.player = player
        try resumePlayer()
        playback.withLock { $0 = Playback(latency: engine.outputNode.presentationLatency) }
    }

    private func resumePlayer() throws {
        #if os(iOS)
        player.play()
        #else
        try player.playAudio()
        #endif
    }

    private func teardown() {
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        input = nil
        report = nil
        halt()
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }

    private func halt() {
        let ran = playback.withLock { state in
            defer { state = Playback() }
            return state.latency != nil
        }
        if ran { report?(.playbackLost) }
        engine?.inputNode.removeTap(onBus: 0)
        player.stop()
        engine?.stop()
        engine = nil
    }

    private func schedule(_ pcm: Data) {
        let frames = pcm.count / 2
        guard engine != nil, frames > 0,
              let buffer = AVAudioPCMBuffer(pcmFormat: Self.playFormat, frameCapacity: .init(frames)),
              let out = buffer.floatChannelData?[0] else { return }
        buffer.frameLength = .init(frames)
        pcm.withUnsafeBytes { raw in
            for i in 0..<frames {
                out[i] = Float(raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)) / 32768
            }
        }
        player.scheduleBuffer(buffer)
    }

    /// The engine stops itself when a device or a route changes.
    private func observe() {
        // object nil: a restart makes a new engine.
        on(.AVAudioEngineConfigurationChange, .configuration) { $0.restartIfStopped() }
        #if os(iOS)
        on(AVAudioSession.routeChangeNotification, .route) { $0.restartIfStopped() }
        on(AVAudioSession.mediaServicesWereResetNotification, .servicesReset) { $0.restart(after: 0) }
        observers.append(NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { [weak self] note in
            let begins = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue
            guard let self else { return }
            queue.async { [self] in
                report?(.changed(begins ? .interruptionBegan : .interruptionEnded))
                if begins { halt() } else { restart(after: 0) }
            }
        })
        #endif
    }

    private func on(_ name: Notification.Name, _ change: VoiceAudioChange, _ body: @escaping @Sendable (DeviceAudio) -> Void) {
        observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
            guard let self else { return }
            queue.async { [self] in
                report?(.changed(change))
                body(self)
            }
        })
    }

    private func restartIfStopped() {
        // No engine: an interruption or a pending restart owns the next start.
        if let engine, !engine.isRunning { restart(after: 0.3) }
    }

    private func restart(after delay: Double, because failure: VoiceAudioFailure = .unstable) {
        halt()
        guard recovery.goesOn(at: ProcessInfo.processInfo.systemUptime) else { return report?(.failed(failure)) ?? () }
        queue.asyncAfter(deadline: .now() + delay) { [self] in
            guard input != nil, engine == nil else { return }
            if let failure = attempt(VoiceAudioChange.restarted) { restart(after: Self.triesAgainAfter, because: failure) }
        }
    }
}

private extension VoiceAudioFormats.Side {
    init(_ format: AVAudioFormat) { self.init(rate: format.sampleRate, channels: format.channelCount) }
    var isUsable: Bool { rate > 0 && channels > 0 }
}

/// Bounds the time of restarts that fail or do not last. It must end before
/// the session's `inputDeadline`, which knows no reason.
struct Recovery {
    static let limit = 6.0, lasts = 3.0
    private var began: Double?
    private var startedAt: Double?

    mutating func started(at now: Double) { startedAt = now }

    /// Asked before each restart.
    mutating func goesOn(at now: Double) -> Bool {
        if let startedAt, now - startedAt >= Self.lasts { began = nil }
        startedAt = nil
        began = began ?? now
        return now - began! < Self.limit
    }
}

/// Channel 0 of any float input, as PCM16 24 kHz. Voice processing can
/// deliver several channels; the first is the processed voice.
final class InputConverter: @unchecked Sendable {
    private static let out = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: PCM.rate, channels: 1, interleaved: true)!
    private var converter: AVAudioConverter?
    private var buffers: (source: AVAudioPCMBuffer, result: AVAudioPCMBuffer)?

    func convert(_ buffer: AVAudioPCMBuffer) -> Data? {
        let frames = buffer.frameLength, rate = buffer.format.sampleRate
        guard frames > 0, let from = buffer.floatChannelData else { return nil }
        if converter?.inputFormat.sampleRate != rate {
            converter = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1).flatMap { AVAudioConverter(from: $0, to: Self.out) }
            converter?.primeMethod = .none
            buffers = nil
        }
        guard let converter else { return nil }
        if buffers.map({ $0.source.frameCapacity < frames }) != false {
            guard let source = AVAudioPCMBuffer(pcmFormat: converter.inputFormat, frameCapacity: frames),
                  let result = AVAudioPCMBuffer(pcmFormat: Self.out, frameCapacity: .init(Double(frames) * PCM.rate / rate) + 64)
            else { return nil }
            buffers = (source, result)
        }
        guard let (source, result) = buffers else { return nil }
        source.frameLength = frames
        let stride = buffer.stride
        for i in 0..<Int(frames) { source.floatChannelData![0][i] = from[0][i * stride] }

        // The input block runs inside `convert`, on this thread.
        nonisolated(unsafe) var next: AVAudioPCMBuffer? = source
        var error: NSError?
        converter.convert(to: result, error: &error) { _, status in
            defer { next = nil }
            status.pointee = next == nil ? .noDataNow : .haveData
            return next
        }
        guard error == nil, result.frameLength > 0 else { return nil }
        return Data(bytes: result.int16ChannelData![0], count: Int(result.frameLength) * 2)
    }
}
