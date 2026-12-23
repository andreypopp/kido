import Foundation

/// A full-duplex voice model. All audio is PCM16 little-endian, mono, 24 kHz.
/// One instance is one session: `start` once, then read `events` to its end.
public protocol VoiceModel: Sendable {
    /// Ends after exactly one `.closed`, whatever goes wrong.
    var events: AsyncStream<VoiceModelEvent> { get }
    /// `history` is earlier talk that the model knows but did not hear.
    func start(context: String, history: [Caption])
    func send(audio: Data)
    /// `delegation` is one of this session, or nil for the talk as a whole.
    /// `aloud`: the model says it, in its own words.
    func deliver(_ text: String, for delegation: String?, aloud: Bool)
    /// Asks for a graceful close; `.closed` follows within a deadline.
    func close()
}

public enum VoiceModelEvent: Sendable {
    case started(VoiceCode)
    case audio(Data)
    /// Milliseconds on the session's wall clock, which starts with it.
    case caption(Caption.Speaker, String, startMs: Int, endMs: Int)
    case delegate(id: String)
    case problem(String, VoiceCode)
    /// `text` is the server's own. `seconds` is nil when the final usage was
    /// not confirmed.
    case closed(VoiceModelEnd, text: String?, seconds: Int?)
}

public enum VoiceModelEnd: Sendable, Equatable {
    case requested, expired
    case lost(VoiceCode)
    /// A rate limit, or a quota that the model does not name.
    case throttled(VoiceCode)
    case keyRefused(VoiceCode)
    /// A safety filter.
    case content
    case httpRefused(Int)
    case refused(VoiceCode)
}

public struct Caption: Identifiable, Sendable {
    public enum Speaker: Sendable { case user, voice }
    public let id: Int
    public let speaker: Speaker
    public internal(set) var text: String
}
