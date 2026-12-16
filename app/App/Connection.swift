import Foundation
import KidoPairing
import KoClient
import KoClientKit
import KoModel
import SidebarFeed

@MainActor final class Connection {
    enum Operation { case connect, directory(KoEndpoint), start(KoEndpoint?), restart }
    enum FailureReason {
        case launch(Failure), unreachable(String), remote(RemoteFailure), disconnected(String), restart(Failure)
    }
    enum Recovery { case stopped, retrying(KoEndpoint) }
    enum State {
        case idle
        case stopping, stoppedByUser
        case connecting(Operation)
        case up(KoEndpoint)
        case down(reason: FailureReason, recovery: Recovery)
        case mismatch(code: ko_code, server: KoSchema.Version, own: KoSchema.Version, delivery: SheetDelivery = .pending)
        case refused(String)
        case security(TLSFailure, delivery: SheetDelivery = .pending)
        case changed(Failure)
    }
    enum TLSFailure {
        case identity
        case serverCertificate(String)

        init?(code: ko_code, detail: String) {
            switch code {
            case KO_ERR_IDENTITY: self = .identity
            case KO_ERR_TLS: self = .serverCertificate(detail)
            default: return nil
            }
        }
    }

    enum ClientFailure {
        case security(TLSFailure), refused, retrying

        init(code: ko_code, detail: String) {
            if let failure = TLSFailure(code: code, detail: detail) { self = .security(failure) }
            else if code == KO_ERR_REFUSED { self = .refused }
            else { self = .retrying }
        }
    }

    var failurePresentation: (title: String, detail: String)? {
        let title = host.label
        switch state {
        case .down(let reason, _):
            switch reason {
            case .launch(let failure): return ("Kido could not start the ko server", failure.message)
            case .unreachable(let message): return ("Kido could not reach \(title)", message)
            case .remote(let failure):
                if case .start = failure, host == .local { return ("Could not start the ko server", failure.banner(host.label).detail) }
                return failure.banner(host.label)
            case .disconnected(let message): return ("Disconnected from \(title)", message)
            case .restart(let failure): return ("Could not restart the ko server", failure.message)
            }
        case .mismatch: return ("Disconnected from \(title)", "The server and Kido.app are from different releases.")
        case .refused(let message): return ("The ko server refused the connection", message)
        case .security(let failure, _):
            switch failure {
            case .identity: return ("\(title) does not accept this Mac's certificate", "Pair again with a new code from the server.")
            case .serverCertificate(let reason): return ("\(title)'s certificate is not valid", reason)
            }
        case .changed(let failure): return ("Relaunch Kido.app", failure.message)
        default: return nil
        }
    }
    var menuFailureReason: String? {
        guard let text = failurePresentation else { return nil }
        if case .security(.identity, _) = state { return text.title }
        return text.detail.isEmpty ? text.title : text.detail
    }
    var sessionPresentation: SessionMenuRow.HeaderState {
        switch state {
        case .up: .ready
        case .idle, .connecting, .stopping, .down(_, .retrying): .recovering
        case .stoppedByUser: .needsUser("Stopped")
        case .down(_, .stopped), .mismatch, .refused, .security, .changed:
            .needsUser(menuFailureReason ?? "Reconnect to this host.")
        }
    }
    enum Permission { case ask, allow, deny }
    private enum DirectoryPresentation {
        case hostAttempt
        case loadingGroup
        case listed(KoModel)
    }
    enum SheetDelivery {
        case pending
        case presenting(SheetClaim)
        case dismissed
    }
    struct SheetClaim: Equatable {
        let id = UUID()
        let generation: Int
    }
    private var sheetDelivery: SheetDelivery? {
        switch state {
        case .mismatch(_, _, _, let delivery), .security(_, let delivery): delivery
        default: nil
        }
    }
    private func setSheetDelivery(_ delivery: SheetDelivery) {
        switch state {
        case .mismatch(let code, let server, let own, _): state = .mismatch(code: code, server: server, own: own, delivery: delivery)
        case .security(let failure, _): state = .security(failure, delivery: delivery)
        default: break
        }
    }
    func askForSheet() -> SheetClaim? {
        guard case .pending? = sheetDelivery else { return nil }
        let claim = SheetClaim(generation: generation)
        setSheetDelivery(.presenting(claim))
        return claim
    }
    func accepts(_ claim: SheetClaim) -> Bool {
        guard accepts(claim.generation), case .presenting(let active)? = sheetDelivery, active == claim else { return false }
        return true
    }
    func finishSheet(_ claim: SheetClaim, dismissed: Bool) {
        guard accepts(claim) else { return }
        setSheetDelivery(dismissed ? .dismissed : .pending)
    }

    struct PaneKey: Hashable {
        let instance: ServerInstance
        let pane: PaneID
    }

    private struct Shown {
        var value: ShownRecord?
        var awaited: String?
    }
    private var shownRecords: [PaneKey: Shown] = [:]
    var shownChanged: (PaneKey, ShownRecord?) -> Void = { _, _ in }
    var mountedReports: (PaneKey) -> [ShownRecord] = { _ in [] }

    func show(_ record: ShownRecord, instance: ServerInstance, pane: PaneID) {
        let key = PaneKey(instance: instance, pane: pane)
        guard model?.instance == instance.description, let pane = model?.pane(pane) else { return }
        let before = shownRecords[key]?.value
        if case .record(let id) = record, !live(record, in: pane) {
            shownRecords[key] = Shown(value: before, awaited: id)
            return
        }
        shownRecords[key] = Shown(value: record)
        if before != record { shownChanged(key, record) }
    }

    func report(_ record: ShownRecord?, first: Bool, instance: ServerInstance, pane: PaneID) -> ShownRecord? {
        let key = PaneKey(instance: instance, pane: pane)
        if first, let value = shownRecords[key]?.value, model?.instance == instance.description {
            return record == nil ? value : nil
        }
        if first, shownRecords[key]?.awaited != nil { return nil }
        if let record { show(record, instance: instance, pane: pane) }
        return nil
    }

    private func live(_ record: ShownRecord, in pane: KoSchema.PaneJson) -> Bool {
        if case .record(let id) = record {
            return pane.status?.programStatus.records.contains { $0.id == id } == true
        }
        return true
    }

    func shownRecords(in instance: ServerInstance) -> [PaneID: ShownRecord] {
        Dictionary(uniqueKeysWithValues: shownRecords.compactMap { key, shown in
            guard key.instance == instance, let record = shown.value else { return nil }
            return (key.pane, record)
        })
    }

    struct CloseIntent {
        let id = UUID()
    }
    private(set) var closeIntents: [PaneKey: CloseIntent] = [:]

    func beginClose(_ key: PaneKey) -> UUID? {
        guard closeIntents[key] == nil else { return nil }
        let intent = CloseIntent()
        closeIntents[key] = intent
        return intent.id
    }

    @discardableResult func finishClose(_ key: PaneKey, id: UUID, state: KoSchema.MessageState?) -> Bool {
        guard closeIntents[key]?.id == id else { return false }
        if state == .acked { closeIntents.removeValue(forKey: key) }
        return true
    }

    func refuseClose(_ key: PaneKey, id: UUID) -> Bool {
        guard closeIntents[key]?.id == id else { return false }
        closeIntents.removeValue(forKey: key)
        return true
    }

    let id = UUID()
    let host: Host
    let identities: IdentityStore?
    private let paths: PathMonitor?
    private let probeTLS: @Sendable (KoEndpoint, TimeInterval) async -> KoClient.Probe
    private(set) var state = State.idle
    private(set) var generation = 0
    private(set) var ssh: SSH?
    private var task: Task<Void, Never>?
    private var recovering: Task<Void, Never>?
    private var drain: Drain?
    private var alive = true
    private var directory: KoClient?
    private var sessionEditor: LayoutEditor?
    func validates(_ target: SessionMenuRow.Target) -> Bool {
        id == target.place && sessionPresentation == .ready && model?.instance == target.instance.description
            && model?.layout.layout.sessionEntry(target.session) != nil
    }
    func editSession(_ target: SessionMenuRow.Target, _ edit: KoSchema.Edit, done: @escaping LayoutEditor.Done) {
        guard validates(target), model?.layout.layout.session(target.session) != nil, let sessionEditor else { return done(.failure(Failure(message: "The session is no longer available"))) }
        let token = generation
        sessionEditor.submit(edit) { [weak self] result in
            guard let self, accepts(token), model?.instance == target.instance.description else { return }
            done(result)
        }
    }
    func delete(_ object: CloseTarget, in target: SessionMenuRow.Target, done: @escaping (String?) -> Void) {
        guard validates(target), let directory else { return done("The session is no longer available") }
        let exists: Bool = switch object {
        case .session(let id): id == target.session
        case .window(let id): model?.layout.layout.session(target.session)?.windows.contains { $0.id == id } == true
        case .pane(let id): model?.layout.layout.locate(id)?.session.id == target.session
        }
        guard exists else { return done("The item is no longer available") }
        let token = generation
        Task { [weak self] in
            let error = await Task.detached { () -> String? in
                do {
                    switch object {
                    case .session(let id): try directory.delete(KO_DELETE_SESSION, id)
                    case .window(let id): try directory.delete(KO_DELETE_WINDOW, id)
                    case .pane(let id): try directory.delete(KO_DELETE_PANE, id)
                    }
                    return nil
                }
                catch { return failureText(error) }
            }.value
            guard let self, accepts(token), model?.instance == target.instance.description else { return }
            done(error)
        }
    }
    func closeRecord(_ target: SessionMenuRow.Target, pane: PaneID, record: String, done: @escaping (String?) -> Void) {
        guard validates(target), model?.layout.layout.locate(pane)?.session.id == target.session, let directory else { return done("The pane is no longer available") }
        let token = generation
        Task { [weak self] in
            let error = await Task.detached { () -> String? in
                do { _ = try directory.closeRecord(pane: pane, id: record); return nil }
                catch { return failureText(error) }
            }.value
            guard let self, accepts(token), model?.instance == target.instance.description else { return }
            done(error)
        }
    }
    var closeProjection: PaneProjection {
        PaneProjection(model.flatMap { Snapshot(model: $0, marks: $0.runtimeMarks) })
    }

    func closeRoot(_ target: SessionMenuRow.Target, pane: PaneID) async throws -> KoSchema.Posted {
        let projection = closeProjection
        guard validates(target), projection.placements[pane]?.session == target.session,
              projection.items[pane]?.item.acceptsRootClose == true, let directory else {
            throw KoError(code: KO_ERR_REFUSED, detail: "The pane no longer accepts a close message")
        }
        #if KIDO_VISUAL
        if let testRootClose { return try await testRootClose(pane) }
        #endif
        return try await Task.detached { try directory.closeRecord(pane: pane, id: "") }.value
    }

    private var presentation = DirectoryPresentation.loadingGroup
    var model: KoModel? {
        if case .listed(let model) = presentation { return model }
        return nil
    }
    func markHostAttempt() { if model == nil { presentation = .hostAttempt } }
    var isHostAttempt: Bool { if case .hostAttempt = presentation { return true }; return false }
    private var promptDrafts: [PromptDraft.Key: PromptDraft] = [:]
    private var pendingRead: Int?
    private var attemptedStart = false
    var changed: () -> Void = {}
    enum DirectoryChange { case sessions(becameGroup: Bool), content }
    var directoryChanged: (DirectoryChange) -> Void = { _ in }
    var programFailed: (KoSchema.ProgramFailure) -> Void = { _ in }
    var log: (String) -> Void = note
    var clipboardPermission: [ClipboardConsent.Capability: Permission] = [:]
    var uploadPermission = Permission.ask
    let ended = DispatchGroup()
    var serverDir: String {
        #if KIDO_VISUAL || KIDO_STRESS
        if let testServerDir { return testServerDir }
        #endif
        return tools.serverDir
    }
    var endpoint: KoEndpoint? {
        switch state {
        case .up(let endpoint), .connecting(.directory(let endpoint)), .down(_, .retrying(let endpoint)): endpoint
        case .connecting(.start(let endpoint)): endpoint
        default: nil
        }
    }

    init(host: Host, identities: IdentityStore? = nil, paths: PathMonitor? = nil,
         probeTLS: @escaping @Sendable (KoEndpoint, TimeInterval) async -> KoClient.Probe = { endpoint, timeout in await Task.detached { KoClient.probe(endpoint: endpoint, within: timeout) }.value }) {
        self.host = host
        self.identities = identities
        self.paths = paths
        self.probeTLS = probeTLS
    }

    private func accepts(_ token: Int) -> Bool { alive && generation == token }
    private func publish(_ state: State) {
        self.state = state
        if case .connecting(.directory(let endpoint)) = state, directory == nil { dialDirectory(endpoint) }
        changed()
    }
    func register(_ client: KoClient) { paths?.register(client) }
    func unregister(_ client: KoClient) { paths?.unregister(client) }

    private func dialDirectory(_ endpoint: KoEndpoint) {
        let token = generation
        do {
            let client = try KoClient.connect(endpoint: endpoint, hello: KoHello(name: "directory", focused: false)) { [weak self] event in
                guard let self, accepts(token) else { return }
                directoryEvent(event)
            }
            directory = client
            register(client)
            Notifier.shared.connected()
        } catch {
            if let error = error as? KoError, let failure = TLSFailure(code: error.code, detail: error.detail) { security(failure) }
            else { publish(.down(reason: .unreachable(String(describing: error)), recovery: .stopped)) }
        }
    }

    private func directoryEvent(_ event: KoEvent) {
        switch event {
        case .welcome:
            attemptedStart = false
            switch state {
            case .connecting(.directory(let endpoint)), .connecting(.start(.some(let endpoint))), .down(_, .retrying(let endpoint)): publish(.up(endpoint))
            default: break
            }
        case .layout, .model:
            guard pendingRead == nil else { return }
            let token = generation
            pendingRead = token
            DispatchQueue.main.async { [weak self] in
                guard let self, accepts(token), pendingRead == token else { return }
                pendingRead = nil
                #if KIDO_VISUAL
                testDirectoryReads += 1
                #endif
                guard let model = try? directory?.model() else { return }
                receiveDirectoryModel(model)
            }
        case .failed(let code, let message):
            switch ClientFailure(code: code, detail: message) {
            case .security(let failure): return security(failure)
            case .refused: return refused(message)
            case .retrying: break
            }
            if code == KO_ERR_NO_SERVER, !attemptedStart, host == .local || ssh != nil { return startServer() }
            if code == KO_ERR_SILENT { ssh?.master?.stop() }
            if let endpoint { publish(.down(reason: .disconnected(message), recovery: .retrying(endpoint))) }
            else { publish(.down(reason: .unreachable(message), recovery: .stopped)) }
        case .programFailed(let failure):
            log("page program failed pane=\(failure.pane) session=\(failure.session) window=\(failure.window?.description ?? "floating") command=\(failure.command) exit=\(failure.exit) cut=\(failure.cut)\n\(failure.output)")
            programFailed(failure)
        case .mismatch(let code, let server, let own): mismatch(code: code, server: server, own: own)
        default: break
        }
    }

    private func receiveDirectoryModel(_ model: KoModel) {
        let previous = self.model
        let becameGroup = isHostAttempt
        presentation = .listed(model)
        if !closeIntents.isEmpty || !shownRecords.isEmpty {
            let panes = Dictionary(uniqueKeysWithValues: model.panes.map { ($0.id, $0) })
            closeIntents = closeIntents.filter { key, _ in key.instance.description == model.instance && panes[key.pane] != nil }
            for (key, before) in shownRecords {
                var next = before
                if key.instance.description == model.instance, let pane = panes[key.pane] {
                    if let id = next.awaited, live(.record(id), in: pane) {
                        next = Shown(value: .record(id))
                    } else if let value = next.value, !live(value, in: pane) {
                        next.value = mountedReports(key).first { live($0, in: pane) }
                    }
                } else { next = Shown() }
                shownRecords[key] = next.value == nil && next.awaited == nil ? nil : next
                if before.value != next.value { shownChanged(key, next.value) }
            }
        }
        if previous?.instance != model.instance || sessionEditor == nil, let directory { sessionEditor = LayoutEditor(perform: { try directory.edit($0) }) }
        sessionEditor?.layoutChanged(revision: model.layout.revision)
        Notifier.shared.update(host: host)
        if !promptDrafts.isEmpty {
            let valid = validDrafts()
            promptDrafts = promptDrafts.filter { key, _ in valid(key) }
        }
        if previous?.instance != model.instance || previous?.layout.layout.openSessions.map(\.id) != model.layout.layout.openSessions.map(\.id) || previous?.layout.layout.openSessions.map(\.name) != model.layout.layout.openSessions.map(\.name) { directoryChanged(.sessions(becameGroup: becameGroup)) }
        else { directoryChanged(.content) }
    }

    private func validDrafts() -> (PromptDraft.Key) -> Bool {
        guard let model else { return { _ in false } }
        let instance = model.instance
        let panes = Set(model.panes.map(\.id))
        return { $0.instance.description == instance && panes.contains($0.target.pane) }
    }
    func loadDraft(_ key: PromptDraft.Key) -> PromptDraft? { promptDrafts[key] }
    func saveDraft(_ key: PromptDraft.Key, _ draft: PromptDraft?) {
        promptDrafts[key] = validDrafts()(key) ? draft : nil
    }

    func start() {
        guard alive else { return }
        reset()
        let token = generation
        publish(.connecting(.connect))
        #if KIDO_VISUAL
        if let testConnect {
            task = Task { [self] in
                do throws(Failure) {
                    let endpoint = try await testConnect()
                    guard accepts(token) else { return }
                    publish(.connecting(.directory(endpoint)))
                } catch {
                    guard accepts(token) else { return }
                    publish(.down(reason: .unreachable(error.message), recovery: .stopped))
                }
            }
            return
        }
        if let testEndpoint { publish(.connecting(.directory(testEndpoint))); return }
        #endif
        task = Task { [self] in
            guard accepts(token) else { return }
            switch host {
            case .local:
                do throws(Failure) {
                    let socket = try await KoServer.launch(dir: serverDir)
                    guard accepts(token) else { return }
                    publish(.connecting(.directory(.unix(socket))))
                } catch {
                    guard accepts(token) else { return }
                    publish(.down(reason: .launch(error), recovery: .stopped))
                }
            case .tls(let host):
                guard let identities else { return publish(.security(.identity)) }
                do {
                    let loaded = try await Task.detached {
                        try identities.load(host).certificate
                    }.value
                    guard accepts(token) else { return }
                    let endpoint = identities.endpoint(for: host, certificate: loaded)
                    let result = await probeTLS(endpoint, 20)
                    guard accepts(token) else { return }
                    switch result {
                    case .compatible: publish(.connecting(.directory(endpoint)))
                    case .mismatch(let code, let server): mismatch(code: code, server: server, own: KoClient.version)
                    case .unreachable(let code, let detail):
                        if let failure = TLSFailure(code: code, detail: detail) { security(failure) }
                        else { publish(.down(reason: .unreachable(detail), recovery: .stopped)) }
                    }
                } catch {
                    guard accepts(token) else { return }
                    security(.identity)
                }
            case .remote(let alias):
                let session: SSH
                do throws(Failure) { session = try SSH(alias) } catch { return remoteFailed(.ssh(error)) }
                ssh = session
                #if KIDO_VISUAL || KIDO_STRESS
                session.testConfiguration = ProcessInfo.processInfo.environment["KIDO_APP_SSH_CONFIG"]
                testSSH?(session)
                #endif
                let closing = Drain()
                drain = closing
                do throws(RemoteFailure) {
                    let opened = try await session.open(drain: closing) { [weak self] failure in self?.masterLost(failure, generation: token) }
                    guard accepts(token) else { return }
                    publish(.connecting(.directory(.unix(opened))))
                } catch {
                    guard accepts(token) else { return }
                    remoteFailed(error)
                }
            }
        }
    }

    var canStop: Bool {
        guard case .up = state else { return false }
        switch host {
        case .local: return true
        case .remote: return ssh?.master?.process.isRunning == true && ssh?.remoteDir != nil
        case .tls: return false
        }
    }

    func stopServer(done: @escaping (Failure?) -> Void) {
        guard alive, canStop else { return }
        invalidateClients()
        let token = generation
        publish(.stopping)
        task = Task { [self] in
            do throws(Failure) {
                #if KIDO_VISUAL
                if let testStopServer { try await testStopServer() }
                else { try await performStop() }
                #else
                try await performStop()
                #endif
                guard accepts(token) else { return }
                cleanupTransport()
                presentation = .loadingGroup
                publish(.stoppedByUser)
                done(nil)
            } catch {
                guard accepts(token) else { return }
                start()
                done(error)
            }
        }
    }

    private func performStop() async throws(Failure) {
        if host == .local { try await KoServer.stop(dir: serverDir) }
        else if let ssh, let drain { try await ssh.stopServer(drain: drain) }
        else { throw Failure(message: "The server is no longer available") }
    }

    func reconnect() {
        switch state {
        case .connecting, .stopping, .changed: break
        case .refused where host == .local: restartServer()
        case .up, .down(_, .retrying):
            if host == .local { startServer() } else { start() }
        default: start()
        }
    }

    func startServer() {
        guard alive, host == .local || ssh != nil else { return }
        switch state { case .stopping, .stoppedByUser: return; default: break }
        attemptedStart = true
        let token = generation
        let endpoint = endpoint
        publish(.connecting(.start(endpoint)))
        task = Task { [self] in
            guard accepts(token) else { return }
            do throws(RemoteFailure) {
                #if KIDO_VISUAL
                await testStartServerGate?()
                #endif
                if host == .local {
                    do throws(Failure) { _ = try await KoServer.launch(dir: serverDir) }
                    catch { throw .start(error.message) }
                } else if let ssh, let drain {
                    try await ssh.ensure(drain: drain)
                    ssh.publishAgent(drain: drain)
                }
                guard accepts(token), case .connecting(.start) = state else { return }
                if let endpoint { publish(.connecting(.directory(endpoint))) }
            } catch {
                guard accepts(token) else { return }
                reset()
                attemptedStart = true
                publish(.down(reason: .remote(error), recovery: .stopped))
            }
        }
    }

    func restartServer() {
        guard alive, host == .local else { return }
        reset()
        let token = generation
        publish(.connecting(.restart))
        task = Task { [self] in
            guard accepts(token) else { return }
            do throws(Failure) {
                try await KoServer.stop(dir: serverDir)
                guard accepts(token) else { return }
                start()
            } catch {
                guard accepts(token) else { return }
                publish(.down(reason: .restart(error), recovery: .stopped))
            }
        }
    }

    private func remoteFailed(_ failure: RemoteFailure) {
        if case .mismatch(let code, let server) = failure { return mismatch(code: code, server: server, own: KoClient.version) }
        publish(.down(reason: .remote(failure), recovery: .stopped))
    }
    private func mismatch(code: ko_code, server: KoSchema.Version, own: KoSchema.Version) {
        reset()
        publish(.mismatch(code: code, server: server, own: own))
    }
    private func security(_ failure: TLSFailure) { reset(); publish(.security(failure)) }
    private func refused(_ message: String) { reset(); publish(.refused(message)) }
    func bundleChanged(_ failure: Failure) { reset(); publish(.changed(failure)) }

    private func masterLost(_ failure: Failure, generation token: Int) {
        guard accepts(token), recovering == nil, let endpoint, let ssh, let drain else { return }
        recovering = Task { [self] in
            var delay: TimeInterval = 1
            var detail = failure.message
            while accepts(token), !Task.isCancelled {
                publish(.down(reason: .disconnected(detail), recovery: .retrying(endpoint)))
                do throws(Failure) {
                    try await ssh.recover(drain: drain)
                    guard accepts(token) else { return }
                    if ssh.master?.process.isRunning == true { recovering = nil; return }
                    detail = "The SSH connection to \(host.label) ended again."
                } catch {
                    guard accepts(token) else { return }
                    detail = error.message
                    if case .terminal = error {
                        reset()
                        return publish(.down(reason: .remote(.ssh(error)), recovery: .stopped))
                    }
                }
                try? await Task.sleep(for: .seconds(delay))
                delay = min(delay * 2, 30)
            }
        }
    }

    private func reset() {
        invalidateClients()
        cleanupTransport()
    }

    private func invalidateClients() {
        generation += 1
        pendingRead = nil
        if let directory { unregister(directory); directory.close() }
        directory = nil
        sessionEditor = nil
        attemptedStart = false
        clipboardPermission = [:]
        uploadPermission = .ask
        task?.cancel()
        task = nil
        recovering?.cancel()
        recovering = nil
    }

    private func cleanupTransport() {
        let closing = drain
        drain = nil
        if let closing {
            ended.enter()
            closing.ended.notify(queue: .global()) { @Sendable [ended] in ended.leave() }
            closing.close()
        }
        if let ssh {
            ended.enter()
            ssh.ended.notify(queue: .global()) { @Sendable [ended] in ended.leave() }
            ssh.stop(after: closing)
        }
        ssh = nil
    }
    func close() { guard alive else { return }; alive = false; Notifier.shared.forget(self); reset(); presentation = .loadingGroup; promptDrafts = [:] }

    #if KIDO_VISUAL || KIDO_STRESS
    #if KIDO_VISUAL
    var testPromptDrafts: [PromptDraft.Key: PromptDraft] {
        get { promptDrafts }
        set { promptDrafts = newValue }
    }
    var testDirectoryReads = 0
    var testRootClose: ((PaneID) async throws -> KoSchema.Posted)?
    var testEndpoint: KoEndpoint?
    var testConnect: (() async throws(Failure) -> KoEndpoint)?
    func testStoppedByUser() { invalidateClients(); publish(.stoppedByUser) }
    var testStopServer: (() async throws(Failure) -> Void)?
    var testStartServerGate: (() async -> Void)?
    var testDirectoryModel: KoModel? {
        get { model }
        set { if let newValue { receiveDirectoryModel(newValue) } }
    }
    func testReadyDirectory(_ model: KoModel) {
        if case .up = state {} else { state = .up(.unix(serverDir + "/socket")) }
        receiveDirectoryModel(model)
    }
    func testDirectoryEvent(_ event: KoEvent, generation token: Int) {
        guard accepts(token) else { return }
        directoryEvent(event)
    }
    #endif
    var testTask: Task<Void, Never>? { task }
    var testServerDir: String?
    var testSSH: ((SSH) -> Void)?
    #endif
}
