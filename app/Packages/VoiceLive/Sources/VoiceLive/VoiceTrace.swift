/// What happened, for a log. No case can carry words, titles or keys.
public enum VoiceTrace: Sendable, Equatable {
    public enum RequestEnd: Sendable { case finished, failed, cancelled, stopped }
    public enum Drop: Sendable { case userSpoke, silenced }

    case sessionStarted(VoiceCode, ms: Int)
    case sessionEnded(VoiceModelEnd, liveMs: Int, billedSeconds: Int?)
    case problem(VoiceCode)
    case microphoneDenied
    case audioFailed(VoiceAudioFailure)
    case audio(VoiceAudioChange)
    /// No input came for a moment; the session sends silence instead.
    case inputLost, inputReturned
    case caption(Caption.Speaker, startMs: Int, endMs: Int, characters: Int)
    case delegationWithoutWords
    case requestStarted(request: Int, characters: Int, ms: Int)
    case requestEnded(request: Int, RequestEnd, ms: Int)
    /// End of the user's speech to the first audible answer.
    case reply(ms: Int)
    /// A spoken update handed to the model to the next audible speech.
    case result(ms: Int)
    case outputStarted(inMs: Int)
    case outputEnded(ms: Int, dBFS: Int)
    /// `ms`: from the start of the user's speech until the output was dropped.
    case interrupted(ms: Int, inputDBFS: Int)
    case dropped(ms: Int, Drop)
    case userSpeech(ms: Int, dBFS: Int, voiceAudible: Bool)
    case quietInput(dBFS: Int, voiceAudible: Bool)
}

/// An identifier from outside. Text that could be words or a key becomes "unknown".
public struct VoiceCode: Sendable, Equatable, CustomStringConvertible {
    public let description: String

    public init(_ raw: String?) {
        let valid = raw.map { raw in
            (1...80).contains(raw.utf8.count)
                && raw.utf8.allSatisfy { (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 95 || $0 == 46 }
        }
        description = valid == true ? raw! : "unknown"
    }
}
