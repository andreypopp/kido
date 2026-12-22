import Darwin
import Foundation
import KoClientKit
import KoModel
import XCTest

// A caller of the page routes: a WebSocket client of the server's unix socket that joins and splits the pieces.
final class PageCaller: @unchecked Sendable {
    private let descriptor: Int32
    private let lock = NSCondition()
    private var texts: [Data] = []
    private var messages: [Data] = []
    private var closing: (UInt16, String)?
    private var reads = true
    private var number = 1000

    var close: String? { lock.withLock { closing.map { "\($0.0) \($0.1)" } } }
    var ready: KoSchema.InspectReady? {
        guard let text = lock.withLock({ texts.dropFirst().first }), case .ready(let ready)? = try? JSONDecoder().decode(KoSchema.InspectAnswer.self, from: text) else { return nil }
        return ready
    }
    var received: Int { lock.withLock { messages.count } }
    var view: [String: Any]? { lock.withLock { texts.first }.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } }

    @MainActor init(_ dir: String, _ query: String, pane: PaneID = PaneID(number: 1)) throws {
        descriptor = socket(AF_UNIX, SOCK_STREAM, 0)
        let joined = withSocketAddress(dir + "/socket") { [descriptor] in connect(descriptor, $0, $1) }
        guard joined == 0 else { throw POSIXError(.ECONNREFUSED) }
        var on: Int32 = 1
        setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        let version = KoClient.version
        write(Data("GET /page_views/\(pane)/inspect?\(query) HTTP/1.1\r\nHost: ko\r\nKo-Protocol: \(version.protocol)\r\nKo-Vt: \(version.vt)\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n".utf8))
        Thread.detachNewThread { self.read() }
    }

    func pauseReading() { lock.withLock { reads = false } }
    func resumeReading() { lock.withLock { reads = true; lock.broadcast() } }

    private func write(_ data: Data) {
        data.withUnsafeBytes { bytes in
            var offset = 0
            while offset < bytes.count {
                let count = Darwin.write(descriptor, bytes.baseAddress! + offset, bytes.count - offset)
                guard count > 0 else { return }
                offset += count
            }
        }
    }

    private func take(_ count: Int) -> Data? {
        var data = Data(count: count)
        let complete = data.withUnsafeMutableBytes { bytes in
            var offset = 0
            while offset < count {
                let read = Darwin.read(descriptor, bytes.baseAddress! + offset, count - offset)
                guard read > 0 else { return false }
                offset += read
            }
            return true
        }
        return complete ? data : nil
    }

    private func read() {
        var head = Data()
        while !head.suffix(4).elementsEqual(Data("\r\n\r\n".utf8)) {
            guard let byte = take(1) else { return end(0, String(decoding: head, as: UTF8.self)) }
            head += byte
        }
        guard head.starts(with: Data("HTTP/1.1 101".utf8)) else { return end(0, String(decoding: head + (take(1) ?? Data()), as: UTF8.self)) }
        var partial = Data()
        while true {
            lock.withLock { while !reads { lock.wait() } }
            guard let start = take(2) else { return end(0, "dropped") }
            var length = Int(start[1] & 0x7f)
            if length >= 126 {
                guard let wide = take(length == 126 ? 2 : 8) else { return end(0, "dropped") }
                length = wide.reduce(0) { $0 << 8 | Int($1) }
            }
            guard let body = length == 0 ? Data() : take(length) else { return end(0, "dropped") }
            switch start[0] & 0x0f {
            case 1: lock.withLock { texts.append(body) }
            case 2:
                partial += body.dropFirst()
                if body[0] & 0x80 == 0 { lock.withLock { messages.append(partial) }; partial = Data() }
            case 8:
                end(length >= 2 ? UInt16(body[0]) << 8 | UInt16(body[1]) : 1005, String(decoding: body.dropFirst(2), as: UTF8.self))
                frame(8, body)
                return
            default: break
            }
        }
    }

    private func end(_ code: UInt16, _ reason: String) { lock.withLock { closing = closing ?? (code, reason) } }

    private func frame(_ opcode: UInt8, _ body: Data) {
        var bytes = Data([0x80 | opcode])
        if body.count < 126 { bytes.append(0x80 | UInt8(body.count)) }
        else { bytes.append(0x80 | 127); for shift in stride(from: 56, through: 0, by: -8) { bytes.append(UInt8(truncatingIfNeeded: body.count >> shift)) } }
        write(bytes + Data(count: 4) + body)
    }

    func end() { frame(8, Data([0x03, 0xe8])) }
    func stop() { shutdown(descriptor, SHUT_RDWR) }

    func sendRaw(_ message: Data) {
        var rest = message[...]
        repeat {
            let data = rest.prefix(65535)
            rest = rest.dropFirst(65535)
            frame(2, Data([rest.isEmpty ? 0x08 : 0x88]) + data)
        } while !rest.isEmpty
    }

    private var decoded = 0
    private var inner: [[String: Any]] = []
    private var target: String?

    // The messages of the page's target so far, unwrapped.
    @discardableResult func update() -> [[String: Any]] {
        let fresh = lock.withLock { Array(messages[decoded...]) }
        decoded += fresh.count
        for data in fresh {
            guard let outer = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let params = outer["params"] as? [String: Any] else { continue }
            switch outer["method"] as? String {
            case "Target.targetCreated":
                if let info = params["targetInfo"] as? [String: Any], info["type"] as? String == "page", info["isProvisional"] as? Bool != true { target = info["targetId"] as? String }
            case "Target.didCommitProvisionalTarget": target = params["newTargetId"] as? String
            case "Target.dispatchMessageFromTarget":
                if let text = params["message"] as? String, let message = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] { inner.append(message) }
            default: break
            }
        }
        return inner
    }

    var hasTarget: Bool { update(); return target != nil }

    @discardableResult func send(_ method: String, _ params: [String: Any] = [:]) throws -> Int {
        update()
        number += 1
        let message = String(decoding: try JSONSerialization.data(withJSONObject: ["id": number, "method": method, "params": params]), as: UTF8.self)
        sendRaw(try JSONSerialization.data(withJSONObject: ["id": number, "method": "Target.sendMessageToTarget",
                                                             "params": ["targetId": try XCTUnwrap(target), "message": message]]))
        return number
    }

    func result(_ id: Int) -> [String: Any]? { update().first { $0["id"] as? Int == id }.map { $0["result"] as? [String: Any] ?? $0 } }
    func events(_ method: String) -> [[String: Any]] { update().filter { $0["method"] as? String == method }.map { $0["params"] as? [String: Any] ?? [:] } }
}
