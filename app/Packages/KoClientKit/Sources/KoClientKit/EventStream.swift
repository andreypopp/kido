import Foundation
import KoModel

/// The events of a `text/event-stream` body, from its bytes in any pieces.
struct EventStreamParser {
    struct Event: Equatable { let name, data: String }
    struct TooLong: Error {}

    private static let limit = 1 << 20
    private var line: [UInt8] = []
    private var name = "message"
    private var data: [UInt8]?
    private var skipsLineFeed = false

    mutating func append(_ bytes: Data) throws(TooLong) -> [Event] {
        var events: [Event] = []
        for byte in bytes {
            defer { skipsLineFeed = byte == UInt8(ascii: "\r") }
            switch byte {
            case UInt8(ascii: "\n") where skipsLineFeed: break
            case UInt8(ascii: "\n"), UInt8(ascii: "\r"): if let event = endLine() { events.append(event) }
            default:
                line.append(byte)
                if line.count + (data?.count ?? 0) > Self.limit { throw TooLong() }
            }
        }
        return events
    }

    private mutating func endLine() -> Event? {
        defer { line.removeAll(keepingCapacity: true) }
        guard !line.isEmpty else {
            defer { (name, data) = ("message", nil) }
            return data.map { Event(name: name, data: String(decoding: $0, as: UTF8.self)) }
        }
        let field = line.prefix { $0 != UInt8(ascii: ":") }
        var value = line.dropFirst(field.count + 1)
        if value.first == UInt8(ascii: " ") { value = value.dropFirst() }
        switch String(decoding: field, as: UTF8.self) {
        case "event": name = String(decoding: value, as: UTF8.self)
        case "data":
            if data == nil { data = [] } else { data?.append(UInt8(ascii: "\n")) }
            data?.append(contentsOf: value)
        default: break
        }
        return nil
    }
}

public enum WebviewEventsError: Error, Equatable {
    /// No byte of the request left this Mac.
    case unsent
    case http(UInt16)
    /// The server can have the request.
    case lost
    /// The app's own message.
    case failed(String)
}

extension KoClient {
    /// The values of an event stream of a pane's app, as JSON texts. With a
    /// body it is a POST. The end of the reader cancels the request.
    public func webviewEvents(pane: PaneID, path: String, body: Data? = nil) -> AsyncThrowingStream<String, Error> {
        let (values, sink) = AsyncThrowingStream<String, Error>.makeStream()
        let id = UUID()
        var request = URLRequest(url: URL(string: "ko://\(pane)\(path)")!)
        if let body {
            (request.httpMethod, request.httpBody) = ("POST", body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        var parser = EventStreamParser()
        do {
            let fetch = try KoWebviewFetch(client: self, pane: pane, request: request, response: { [weak self] status, _ in
                if status != 200 { self?.endEvents(id, .http(status)) }
            }, body: { [weak self] bytes in
                do {
                    for event in try parser.append(bytes) {
                        switch event.name {
                        case "message": sink.yield(event.data)
                        case "end": return self?.endEvents(id, nil) ?? ()
                        case "fail":
                            struct Failure: Decodable { let message: String }
                            let message = try JSONDecoder().decode(Failure.self, from: Data(event.data.utf8)).message
                            return self?.endEvents(id, .failed(message)) ?? ()
                        default: break
                        }
                    }
                } catch { self?.endEvents(id, .lost) }
            }, end: { [weak self] _ in self?.endEvents(id, .lost) })
            events[id] = (fetch, sink)
        } catch { sink.finish(throwing: WebviewEventsError.unsent) }
        sink.onTermination = { [weak self] _ in Task { @MainActor in self?.endEvents(id, nil) } }
        return values
    }

    func endEvents(_ id: UUID, _ error: WebviewEventsError?) {
        guard let (fetch, sink) = events.removeValue(forKey: id) else { return }
        fetch.cancel()
        sink.finish(throwing: error)
    }
}
