import AppKit
import GhosttyKit
import KoClient
import KoClientKit
import KoModel
import Network
import XCTest
@testable import Kido

final class Outcome: @unchecked Sendable {
    private let lock = NSLock()
    private var state: (onMain: Bool, error: Error?)?
    var finished: Bool { lock.withLock { state != nil } }
    var onMain: Bool { lock.withLock { state?.onMain ?? true } }
    var error: Error? { lock.withLock { state?.error } }

    func run(_ call: () throws -> Void) {
        let onMain = Thread.isMainThread
        let error: Error?
        do { try call(); error = nil } catch let caught { error = caught }
        lock.withLock { state = (onMain, error) }
    }
}

final class Latch: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    var isSet: Bool { lock.withLock { value } }
    func set() { lock.withLock { value = true } }
}

final class Decoded: @unchecked Sendable {
    struct Restore { var onMain: Bool; var thread: String; var generation: UInt64; var offset: UInt64; var continuation: Int }
    private let lock = NSLock()
    private var restores: [Restore] = []
    private var results: [Int32] = []
    var all: [Restore] { lock.withLock { restores } }
    var returned: [Int32] { lock.withLock { results } }

    var hooks: KoViewHooks {
        var hooks = KoViewHooks()
        hooks.beforeRestore = { [self] snapshot in
            var name = [CChar](repeating: 0, count: 64)
            pthread_getname_np(pthread_self(), &name, name.count)
            lock.withLock {
                restores.append(Restore(onMain: Thread.isMainThread, thread: String(decoding: name.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self), generation: snapshot.generation, offset: snapshot.offset, continuation: snapshot.continuation_max_bytes))
            }
        }
        hooks.afterRestore = { [self] result in lock.withLock { results.append(result) } }
        return hooks
    }
}

@MainActor final class KoViewTests: KoTestCase {
    // The pane and its size as the server's layout document gives them.
    private func leaf(_ connection: KoClient) throws -> (pane: PaneID, cols: Int, rows: Int) {
        let window = try XCTUnwrap(try connection.model().layout.layout.windows.first)
        guard case .leaf(let leaf) = window.tree else { throw XCTSkip("not a single pane window") }
        return (leaf.pane, leaf.cols, leaf.rows)
    }

    // Opens a view on a new surface until its snapshot stands at or past `minOffset`:
    // then the pane has printed all that the test needs the snapshot to hold.
    private func settledView(_ connection: KoClient, _ pane: (pane: PaneID, cols: Int, rows: Int), minOffset: UInt64, continuationOverride: Int? = nil, sink: Recorder)
        throws -> (surface: KoSurface, view: KoView, decoded: Decoded) {
        for _ in 0..<100 {
            let surface = KoSurface(cols: pane.cols, rows: pane.rows)
            let decoded = Decoded()
            var hooks = decoded.hooks
            hooks.continuationOverride = continuationOverride
            sink.view = []
            let view = try connection.openView(pane: pane.pane, surface: surface.surface, hooks: hooks) { sink.view.append($0) }
            wait("the first restore") { !sink.restored.isEmpty }
            if let restore = decoded.all.first, restore.offset >= minOffset { return (surface, view, decoded) }
            view.close()
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
        }
        throw XCTSkip("the pane did not print \(minOffset) bytes")
    }

    func testKeysTypedDuringAViewUpgradeReachThePaneOnceInOrder() throws {
        let dir = try stateDir()
        let typed = URL(fileURLWithPath: dir + "/typed")
        _ = try serverWithPane("stty raw -echo; exec cat > '\(typed.path)'", at: dir)
        wait("the pane is taking raw input") { FileManager.default.fileExists(atPath: typed.path) }
        let path = dir + "/gated"
        try FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: false)
        let gate = try ViewUpgradeGate(path: path + "/socket", upstream: dir + "/socket")
        addTeardownBlock { gate.stop() }
        let connection = try connect(path) { _ in }
        let id = try leaf(connection).pane
        let board = NSPasteboard(name: .init("ko-view-input-" + UUID().uuidString))
        addTeardownBlock { @MainActor in board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let pane = try XCTUnwrap(PaneView(runtime: runtime, pane: id, font: 13))
        addTeardownBlock { @MainActor in pane.dispose() }
        pane.attach(connection)
        wait("the server's view upgrade gate") { gate.isHolding }
        func type(_ character: String, keyCode: UInt16) throws {
            let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
                                                      windowNumber: 0, context: nil, characters: character,
                                                      charactersIgnoringModifiers: character, isARepeat: false, keyCode: keyCode))
            pane.keyDown(with: event)
        }
        try type("a", keyCode: 0)
        try type("b", keyCode: 11)
        wait("both writes reached the app with no upgrade") { pane.visualSent == [Data("a".utf8), Data("b".utf8)] }
        XCTAssertEqual(try Data(contentsOf: typed), Data())
        gate.release()
        wait("the view restored") { !pane.restoring }
        try type("c", keyCode: 8)
        wait("the later key reached the program") { (try? Data(contentsOf: typed))?.contains(0x63) == true }
        XCTAssertEqual(try Data(contentsOf: typed), Data("abc".utf8))
    }

    func testAGoneViewKeepsItsSnapshotWhileThePaneRemainsInTheLayout() throws {
        let dir = try stateDir()
        let typed = URL(fileURLWithPath: dir + "/typed")
        _ = try serverWithPane("stty raw -echo; printf 'keep this snapshot'; exec cat > '\(typed.path)'", at: dir)
        let path = try stateDir()
        let gate = try ViewUpgradeGate(path: path + "/socket", upstream: dir + "/socket")
        addTeardownBlock { gate.stop() }
        let connection = try connect(path) { _ in }
        let id = try leaf(connection).pane
        let board = NSPasteboard(name: .init("ko-view-gone-" + UUID().uuidString))
        addTeardownBlock { @MainActor in board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let pane = try XCTUnwrap(PaneView(runtime: runtime, pane: id, font: 13))
        addTeardownBlock { @MainActor in pane.dispose() }
        pane.attach(connection)
        wait("the first view upgrade") { gate.isHolding }
        gate.release()
        wait("the printed text") { pane.visualText.contains("keep this snapshot") }
        let before = pane.visualText
        gate.disconnectView()
        wait("the view tries to reopen") { gate.isHolding }
        gate.refuse(.gone)
        wait("the gone view detaches") { pane.koView == nil }
        XCTAssertEqual(pane.visualText, before)
        XCTAssertEqual(try leaf(connection).pane, id)
        let key = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
                                                windowNumber: 0, context: nil, characters: "a",
                                                charactersIgnoringModifiers: "a", isARepeat: false, keyCode: 0))
        pane.keyDown(with: key)
        wait("the pane refuses the key") { pane.visualBeeps != 0 }
        XCTAssertEqual(pane.visualBeeps, 1)
        XCTAssertEqual(try Data(contentsOf: typed), Data())
    }

    func testARealSnapshotRestoresOnTheViewsDecoderThreadAndTheSurfaceGoesOnLikeALiveOne() throws {
        let printed = "\u{1b}[2J\u{1b}[1;1H\u{1b}[38;2;255;100;0mAB\u{1b}[2;1Hhello\u{1b}(0\u{1b}[3;1H" + String(repeating: "q", count: 80)
        let dir = try serverWithPane(#"stty -echo; printf '\033[2J\033[1;1H\033[38;2;255;100;0mAB\033[2;1Hhello\033(0\033[3;1H'; printf 'q%.0s' $(seq 1 80); read go; printf 'qZ'; exec sleep 60"#)
        let recorder = Recorder()
        let connection = try connect(dir, recorder)
        let pane = try leaf(connection)
        let (restored, view, decoded) = try settledView(connection, pane, minOffset: UInt64(printed.utf8.count), sink: recorder)
        XCTAssertEqual(recorder.view.first, .link(code: KO_OK, message: "view link up"))
        let live = KoSurface(cols: pane.cols, rows: pane.rows)
        live.feed(printed)

        XCTAssertTrue(live.text.contains("hello"))
        XCTAssertEqual(restored.text, live.text, "the restored surface shows what the live one shows")
        let restore = try XCTUnwrap(decoded.all.first)
        XCTAssertFalse(restore.onMain)
        XCTAssertEqual(restore.thread, "ko-view-decoder")
        XCTAssertEqual(restore.generation, 1)
        XCTAssertEqual(recorder.restored.map(\.1), [GHOSTTY_SNAPSHOT_RESTORE_OK])
        XCTAssertEqual(decoded.returned, [Int32(GHOSTTY_SNAPSHOT_RESTORE_OK.rawValue)])

        try view.text(Data("go\n".utf8))
        wait("the bytes after the snapshot") { restored.text.contains("Z") }
        live.feed("qZ")
        XCTAssertEqual(restored.text, live.text, "the charset and the pending wrap went across the snapshot")
        XCTAssertTrue(restored.text.contains(String(repeating: "─", count: 81) + "Z"), restored.text)
        view.close()
    }

    func testASurfaceOfAnotherSizeTakesTheSnapshotsSizeAtTheRestoreAndShowsTheServersScreen() throws {
        let dir = try serverWithPane(#"printf 'hello'; exec sleep 60"#)
        let recorder = Recorder()
        let connection = try connect(dir, recorder)
        let pane = try leaf(connection)
        let surface = KoSurface(cols: 20, rows: 5)
        XCTAssertNotEqual(surface.grid.cols, pane.cols)
        let decoded = Decoded()
        let view = try connection.openView(pane: pane.pane, surface: surface.surface, hooks: decoded.hooks) { recorder.view.append($0) }
        wait("the restore") { !recorder.restored.isEmpty }
        XCTAssertEqual(recorder.restored.map(\.1), [GHOSTTY_SNAPSHOT_RESTORE_OK], "one snapshot is enough")
        XCTAssertEqual(surface.grid.cols, pane.cols)
        XCTAssertEqual(surface.grid.rows, pane.rows)
        let screen = try output(["api", "/panes/\(pane.pane)/screen"], dir: dir)
        XCTAssertEqual(surface.text.trimmingCharacters(in: .whitespacesAndNewlines), screen.trimmingCharacters(in: .whitespacesAndNewlines))
        XCTAssertEqual(surface.text, "hello")
        XCTAssertEqual(decoded.all.map(\.thread), ["ko-view-decoder"])
        view.close()
    }

    func testAnApcOfOnePointFiveMegabytesRestoresWithTheServersLimitAndNotWithAFixedMebibyte() throws {
        let dir = try serverWithPane(#"stty -echo; printf 'ready'; printf '\033_Gx'; head -c 1500000 /dev/zero | tr '\0' a; read go; printf '\033\\ok'; exec sleep 60"#)
        let recorder = Recorder()
        let connection = try connect(dir, recorder)
        let pane = try leaf(connection)
        let printed: UInt64 = 5 + 4 + 1_500_000

        let (fixed, fixedView, fixedDecoded) = try settledView(connection, pane, minOffset: printed, continuationOverride: 1 << 20, sink: recorder)
        XCTAssertEqual(recorder.restored.map(\.1), [GHOSTTY_SNAPSHOT_RESTORE_REJECTED], "a fixed 1 MiB cannot hold the APC")
        XCTAssertEqual(fixed.text, "")
        XCTAssertGreaterThan(try XCTUnwrap(fixedDecoded.all.first).continuation, 1 << 20, "the server announced more")
        fixedView.close()

        let (restored, view, decoded) = try settledView(connection, pane, minOffset: printed, sink: recorder)
        XCTAssertEqual(recorder.restored.map(\.1), [GHOSTTY_SNAPSHOT_RESTORE_OK])
        XCTAssertEqual(try XCTUnwrap(decoded.all.first).continuation, try XCTUnwrap(fixedDecoded.all.first).continuation)
        XCTAssertEqual(restored.text, "ready")
        try view.text(Data("go\n".utf8))
        wait("the end of the APC and the text after it") { restored.text == "readyok" }
        view.close()
    }

    func testAViewCloseDuringARealRestoreFailsItsReadsWaitsForTheRestoreAndLeavesTheSurfaceAlone() throws {
        let dir = try serverWithPane(#"printf 'hello'; exec sleep 60"#)
        let recorder = Recorder()
        let connection = try connect(dir, recorder)
        let pane = try leaf(connection)
        let surface = KoSurface(cols: pane.cols, rows: pane.rows)
        let started = Latch()
        let decoded = Decoded()
        var hooks = decoded.hooks
        let counting = hooks.beforeRestore
        let closing = DispatchSemaphore(value: 0)
        hooks.beforeRestore = { snapshot in
            counting?(snapshot)
            started.set()
            _ = closing.wait(timeout: .now() + 10)
        }
        let view = try connection.openView(pane: pane.pane, surface: surface.surface, hooks: hooks) { recorder.view.append($0) }
        wait("the restore began") { started.isSet }
        mainQueueDrained()
        let eventsBeforeClose = recorder.view
        DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + 0.1) { closing.signal() }
        view.close()
        XCTAssertEqual(decoded.returned, [Int32(GHOSTTY_SNAPSHOT_RESTORE_REJECTED.rawValue)], "close returned before the restore ended")
        XCTAssertEqual(surface.text, "")
        mainQueueDrained()
        XCTAssertEqual(recorder.view, eventsBeforeClose, "no event of a closed view")
    }

    func testTheModelAndTheCallsReachTheServer() throws {
        let dir = try serverWithPane("exec sleep 60")
        let recorder = Recorder()
        let connection = try connect(dir, recorder)
        let model = try connection.model()
        let pane = PaneID(number: 1), window = WindowID(number: 1), session = SessionID(number: 1)
        XCTAssertEqual(model.panes.map(\.id), [pane])
        XCTAssertEqual(model.panes.first?.mark, .none_)
        XCTAssertEqual(model.panes.first?.label, "sh")
        XCTAssertEqual(model.outline, [.session(.init(id: session, name: "s")), .pane(.init(id: pane, window: window))])

        let request = try connection.select(KO_SELECT_WINDOW, window)
        wait("the selection") { recorder.events.contains(.selected(request: request, session: session, window: window, pane: pane, error: nil)) }
        try connection.focus(true)
        try connection.observe([pane], instance: model.instance, attending: true)

        let offMain = Outcome()
        DispatchQueue.global().async {
            offMain.run { _ = try connection.edit(.renameWindow(KoSchema.EditRenameWindow(name: "renamed", window: window))) }
        }
        wait("the call off the main thread") { offMain.finished }
        XCTAssertFalse(offMain.onMain, "a blocking call runs off the main thread")
        XCTAssertNil(offMain.error)
        wait("the model with the new name") { (try? connection.model()).map { $0.layout.layout.windows.map(\.name) } == ["renamed"] }

        XCTAssertThrowsError(try connection.prompt(from: pane, to: .init(pane: pane, record: ""), "hello")) { error in
            XCTAssertEqual((error as? KoError)?.code, KO_ERR_INVALID)
            XCTAssertFalse((error as? KoError)?.detail.isEmpty ?? true, "the server's refusal text")
        }
    }
}

final class ViewUpgradeGate: @unchecked Sendable {
    enum Refusal: String {
        case gone = "410 Gone"
        case failed = "500 Internal Server Error"
    }

    private struct HeldView {
        var client: NWConnection
        var forward: () -> Void
    }

    private let queue = DispatchQueue(label: "ko-view-upgrade-test")
    private let listener: NWListener
    private var connections: [NWConnection] = []
    private var clients: [NWConnection] = []
    private var view: NWConnection?
    private var held: HeldView?
    private var holdJoins = false
    private var join: (() -> Void)?
    var isHolding: Bool { queue.sync { held != nil } }
    var isHoldingJoin: Bool { queue.sync { join != nil } }

    init(path: String, upstream: String) throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .unix(path: path)
        listener = try NWListener(using: parameters)
        let ready = DispatchSemaphore(value: 0)
        let started = Latch()
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready: started.set()
            case .failed: break
            default: return
            }
            ready.signal()
        }
        listener.newConnectionHandler = { [weak self] client in
            guard let self else { client.cancel(); return }
            let server = NWConnection(to: .unix(path: upstream), using: .tcp)
            connections += [client, server]
            client.start(queue: queue)
            server.start(queue: queue)
            relay(from: server, to: client)
            relay(from: client, to: server, request: Data())
        }
        listener.start(queue: queue)
        guard ready.wait(timeout: .now() + 5) == .success, started.isSet else {
            listener.cancel()
            throw URLError(.cannotConnectToHost)
        }
    }

    private func relay(from source: NWConnection, to target: NWConnection, request: Data? = nil) {
        source.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, done, error in
            guard let self else { return }
            guard let data, error == nil else { source.cancel(); target.cancel(); return }
            let bytes = (request ?? Data()) + data
            if request != nil, bytes.range(of: Data("\r\n\r\n".utf8)) == nil, !done, bytes.count < 8192 {
                relay(from: source, to: target, request: bytes)
                return
            }
            let forward = { [weak self] in
                target.send(content: bytes, completion: .contentProcessed { [weak self] error in
                    if done || error != nil { source.cancel(); target.cancel() }
                    else { self?.relay(from: source, to: target) }
                })
            }
            if request != nil, bytes.starts(with: "GET /panes/".utf8), bytes.range(of: Data("/view?".utf8)) != nil {
                view = source
                held = HeldView(client: source, forward: forward)
            } else if request != nil, bytes.starts(with: "GET /client ".utf8) {
                clients.append(source)
                if holdJoins { join = forward } else { forward() }
            } else { forward() }
        }
    }

    func release() { queue.sync { let forward = held?.forward; held = nil; forward?() } }

    func refuse(_ refusal: Refusal) {
        queue.sync {
            guard let client = held?.client else { return }
            held = nil
            let reply = Data("HTTP/1.1 \(refusal.rawValue)\r\nContent-Length: 0\r\n\r\n".utf8)
            client.send(content: reply, completion: .contentProcessed { _ in client.cancel() })
        }
    }

    fileprivate func disconnectView() { queue.sync { view?.cancel(); view = nil } }
    func dropClients() {
        queue.sync {
            holdJoins = true
            clients.forEach { $0.cancel() }
            clients = []
        }
    }

    func holdClientJoins() { queue.sync { holdJoins = true } }
    func releaseClientJoin() {
        queue.sync {
            holdJoins = false
            let forward = join
            join = nil
            forward?()
        }
    }

    func stop() {
        queue.sync {
            listener.cancel()
            connections.forEach { $0.cancel() }
            connections = []
            clients = []
            view = nil
            held = nil
            join = nil
        }
    }
}
