import Foundation
@testable import KoClientKit
import XCTest

final class EventStreamTests: XCTestCase {
    private typealias Event = EventStreamParser.Event

    func testEventsInPiecesOfAnySize() throws {
        let body = Data(": hello\r\ndata: \"При\"\r\n\r\ndata:{\"a\":1}\n\nevent: x\ndata: one\ndata:  two\nid: 7\n\nevent: empty\n\nevent: end\ndata:\n\ndata: cut".utf8)
        let expected = [Event(name: "message", data: "\"При\""), Event(name: "message", data: "{\"a\":1}"),
                        Event(name: "x", data: "one\n two"), Event(name: "end", data: "")]
        for size in [1, 2, 3, 7, body.count] {
            var parser = EventStreamParser()
            let events = try stride(from: 0, to: body.count, by: size).flatMap { try parser.append(body[$0..<min($0 + size, body.count)]) }
            XCTAssertEqual(events, expected, "pieces of \(size)")
        }
    }

    func testAnEventHasALimit() throws {
        let line = Data("data: \(String(repeating: "a", count: 700_000))\n".utf8)
        var parser = EventStreamParser()
        XCTAssertEqual(try parser.append(line + Data("\n".utf8)).count, 1)
        XCTAssertEqual(try parser.append(line), [])
        XCTAssertThrowsError(try parser.append(line))
    }
}
