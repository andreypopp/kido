import Foundation
import KoClientKit
import XCTest

final class PagePiecesTests: XCTestCase {
    func testMessagesSplitAtTheSendLimitAndKeepTheirOrder() throws {
        var outbox = PageOutbox()
        try outbox.append(Data(repeating: 1, count: 65536), kind: .inspect)
        try outbox.append(Data([2]), kind: .picture)
        try outbox.append(Data(), kind: .inspect)
        var pieces: [Data] = []
        outbox.flush { pieces.append($0); return true }
        XCTAssertEqual(pieces.map(\.count), [65536, 2, 2, 1])
        XCTAssertEqual(pieces.map(\.first), [0x88, 0x08, 0x09, 0x08])
    }

    func testARefusedPieceIsSentAgain() throws {
        var outbox = PageOutbox()
        try outbox.append(Data((0..<200_000).map { UInt8(truncatingIfNeeded: $0 / 256) }), kind: .inspect)
        var pieces: [Data] = [], calls = 0
        for _ in 0..<8 {
            outbox.flush { calls += 1; guard calls.isMultiple(of: 2) else { return false }; pieces.append($0); return true }
        }
        XCTAssertEqual(pieces.count, 4)
        var inbox = PageInbox()
        XCTAssertNil(try inbox.receive(pieces[0]))
        XCTAssertNil(try inbox.receive(pieces[1]))
        XCTAssertNil(try inbox.receive(pieces[2]))
        XCTAssertEqual(try inbox.receive(pieces[3]), Data((0..<200_000).map { UInt8(truncatingIfNeeded: $0 / 256) }))
        XCTAssertEqual(try inbox.receive(Data([0x08, 0x7b])), Data([0x7b]))
    }

    func testASentMessageIsReleased() throws {
        var outbox = PageOutbox(), freed = 0
        for _ in 0..<2 {
            let bytes = UnsafeMutableRawPointer.allocate(byteCount: 100_000, alignment: 1)
            try outbox.append(Data(bytesNoCopy: bytes, count: 100_000, deallocator: .custom { pointer, _ in pointer.deallocate(); freed += 1 }), kind: .inspect)
        }
        var pieces = 0
        outbox.flush { _ in pieces += 1; return pieces <= 2 }
        XCTAssertEqual(freed, 1)
    }

    func testTheBoundsOfBothDirections() throws {
        var outbox = PageOutbox()
        let half = Data(count: 32 << 20)
        try outbox.append(half, kind: .inspect)
        try outbox.append(half, kind: .inspect)
        XCTAssertThrowsError(try outbox.append(Data([1]), kind: .inspect)) { XCTAssertEqual($0 as? PageClose, .tooLarge) }
        var inbox = PageInbox()
        let piece = Data([0x88]) + Data(count: 65536)
        for _ in 0..<1024 { XCTAssertNil(try inbox.receive(piece)) }
        XCTAssertThrowsError(try inbox.receive(Data([0x08, 1]))) { XCTAssertEqual($0 as? PageClose, .tooLarge) }
    }

    func testOnlyInspectPiecesComeIn() {
        for piece in [Data(), Data([0x09, 1]), Data([0x04, 1])] {
            var inbox = PageInbox()
            XCTAssertThrowsError(try inbox.receive(piece)) { XCTAssertEqual($0 as? PageClose, .protocolError) }
        }
    }
}
