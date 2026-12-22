import Foundation
import KoClient

public enum PageClose: String, Error {
    case resumed, paused, released
    case processEnded = "process_ended"
    case tooLarge = "message exceeds 64 MiB"
    case protocolError = "protocol"

    public var code: UInt16 {
        switch self {
        case .resumed, .paused, .released: 1000
        case .processEnded: 1001
        case .protocolError: 1002
        case .tooLarge: 1009
        }
    }
}

public enum PagePieceKind: Sendable {
    case inspect, picture

    fileprivate var tag: UInt8 {
        switch self {
        case .inspect: UInt8(KO_PAGE_PIECE_INSPECT)
        case .picture: UInt8(KO_PAGE_PIECE_PICTURE)
        }
    }
}

public enum PagePieces {
    public static let maxMessage = 64 << 20
    fileprivate static let maxData = 65535
    fileprivate static let more = UInt8(KO_PAGE_PIECE_MORE)
}

public struct PageOutbox {
    private struct Message { let kind: PagePieceKind; var data: Data }
    private var messages: [Message] = []
    private var head = 0
    private var offset = 0
    private var unsent = 0

    public init() {}

    public mutating func append(_ data: Data, kind: PagePieceKind) throws(PageClose) {
        guard data.count <= PagePieces.maxMessage - unsent else { throw .tooLarge }
        messages.append(Message(kind: kind, data: data))
        unsent += data.count
    }

    // Sends pieces until `send` refuses one, which stays the next piece.
    public mutating func flush(_ send: (Data) throws -> Bool) rethrows {
        while head < messages.count {
            let message = messages[head]
            let count = min(PagePieces.maxData, message.data.count - offset)
            let last = offset + count == message.data.count
            var piece = Data(capacity: count + 1)
            piece.append(last ? message.kind.tag : message.kind.tag | PagePieces.more)
            let start = message.data.startIndex + offset
            piece.append(message.data[start..<start + count])
            guard try send(piece) else { return }
            unsent -= count
            if last {
                offset = 0
                messages[head].data = Data()
                head += 1
                if head == messages.count || head > 1024 { messages.removeFirst(head); head = 0 }
            } else { offset += count }
        }
    }
}

public struct PageInbox {
    private var partial = Data()

    public init() {}

    public mutating func receive(_ piece: Data) throws(PageClose) -> Data? {
        guard let tag = piece.first, tag & ~PagePieces.more == PagePieceKind.inspect.tag else { throw .protocolError }
        guard piece.count - 1 <= PagePieces.maxMessage - partial.count else { throw .tooLarge }
        partial.append(piece.dropFirst())
        guard tag & PagePieces.more == 0 else { return nil }
        defer { partial = Data() }
        return partial
    }
}
