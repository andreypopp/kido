import Foundation

struct KeptInput {
    enum Offer: Equatable {
        case send, keep, drop, refuse(beep: Bool)
    }

    private enum Outage {
        case opening, reconnecting
    }

    private enum Retention {
        case keeping(since: ContinuousClock.Instant, bytes: Data, lost: Bool)
        case refusing(lost: Bool)
    }

    private enum Phase {
        case up
        case down(Outage, Retention)
        case closed
    }

    private enum Paste {
        case none, keeping(start: Int), swallowing
    }

    static let duration = Duration.seconds(2)
    private static let limit = 4096
    private static let pasteStart = Data("\u{1b}[200~".utf8)
    private static let pasteEnd = Data("\u{1b}[201~".utf8)
    private var phase = Phase.up
    private var paste = Paste.none
    private var lastBeep: ContinuousClock.Instant?

    var capsule: String? {
        guard case .down(let outage, .refusing(let lost)) = phase else { return nil }
        let status = switch outage {
        case .opening: "connecting"
        case .reconnecting: "reconnecting"
        }
        return lost ? status + " · input not sent" : status
    }

    init(openingAt now: ContinuousClock.Instant? = nil) {
        if let now { phase = .down(.opening, .keeping(since: now, bytes: Data(), lost: false)) }
    }

    @discardableResult mutating func linkDown(now: ContinuousClock.Instant) -> Bool {
        guard case .up = phase else { return false }
        phase = .down(.reconnecting, .keeping(since: now, bytes: Data(), lost: false))
        return true
    }

    mutating func linkUp(now: ContinuousClock.Instant) -> Data {
        expired(now: now)
        let bytes = if case .down(_, .keeping(_, let bytes, _)) = phase { bytes } else { Data() }
        phase = .up
        if case .keeping = paste { paste = .none }
        return bytes
    }

    mutating func close() {
        phase = .closed
        if case .keeping = paste { paste = .swallowing }
    }

    mutating func flushClosed() {
        if case .down(_, let retention) = phase { phase = .down(.reconnecting, retention) }
    }

    mutating func expired(now: ContinuousClock.Instant) {
        guard case .down(let outage, .keeping(let since, let bytes, let lost)) = phase, now >= since + Self.duration else { return }
        phase = .down(outage, .refusing(lost: lost || !bytes.isEmpty))
        if case .keeping = paste { paste = .swallowing }
    }

    mutating func offer(_ input: Data, now: ContinuousClock.Instant) -> Offer {
        expired(now: now)
        if case .swallowing = paste {
            if input.suffix(Self.pasteEnd.count) == Self.pasteEnd { paste = .none }
            return .drop
        }
        if case .up = phase { return .send }

        let offset: Int?
        if case .keeping(let start) = paste { offset = start } else { offset = nil }
        if offset == nil, Self.isReport(input) { return .drop }
        let pasting = offset != nil || input.starts(with: Self.pasteStart)
        let open = pasting && input.suffix(Self.pasteEnd.count) != Self.pasteEnd

        switch phase {
        case .up: return .send
        case .closed: break
        case .down(let outage, .keeping(let since, var bytes, let lost)):
            if !lost, input.count <= Self.limit - bytes.count {
                paste = open ? .keeping(start: offset ?? bytes.count) : .none
                bytes.append(input)
                phase = .down(outage, .keeping(since: since, bytes: bytes, lost: false))
                return .keep
            }
            if let offset { bytes.removeLast(bytes.count - offset) }
            phase = .down(outage, .keeping(since: since, bytes: bytes, lost: true))
        case .down(let outage, .refusing): phase = .down(outage, .refusing(lost: true))
        }
        paste = open ? .swallowing : .none
        let beep = lastBeep.map { now - $0 >= .seconds(1) } ?? true
        if beep { lastBeep = now }
        return .refuse(beep: beep)
    }

    private static func isReport(_ input: Data) -> Bool {
        guard input.starts(with: [0x1b, 0x5b]) else { return false }
        var tail = input.dropFirst(2)
        let sgr = tail.first == 0x3c
        switch tail.first {
        case 0x49, 0x4f: return tail.count == 1
        case 0x4d:
            let payload = tail.dropFirst()
            return payload.count == 3 || (payload.count <= 12 && String(bytes: payload, encoding: .utf8)?.unicodeScalars.count == 3)
        case 0x3c:
            guard tail.last == 0x4d || tail.last == 0x6d else { return false }
            tail = tail.dropFirst()
        default: guard tail.last == 0x4d else { return false }
        }
        let fields = tail.dropLast().split(separator: 0x3b, maxSplits: 3, omittingEmptySubsequences: false)
        return fields.count == 3 && fields.enumerated().allSatisfy { index, field in
            let digits = sgr && index > 0 && field.first == 0x2d ? field.dropFirst() : field
            return !digits.isEmpty && digits.allSatisfy { (0x30...0x39).contains($0) }
        }
    }
}
