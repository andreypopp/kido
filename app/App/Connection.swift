import Foundation
import KidoPairing
import KoClient
import KoClientKit
import KoModel

@MainActor final class Connection {
    enum Operation { case connect, start(KoEndpoint?), restart }
    enum FailureReason {
        case launch(Failure), unreachable(String), remote(RemoteFailure), disconnected(String), restart(Failure)
    }
    enum Recovery { case stopped, retrying(KoEndpoint) }
    enum State {
        case idle
        case connecting(Operation)
        case up(KoEndpoint)
        case down(reason: FailureReason, recovery: Recovery)
        case mismatch(code: ko_code, server: KoSchema.Version, own: KoSchema.Version)
        case refused(String)
        case security(TLSFailure)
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

    enum Permission { case ask, allow, deny }

    let id = UUID()
    let host: Host
    let identities: IdentityStore?
    private let paths: PathMonitor?
    private let probeTLS: @Sendable (KoEndpoint, TimeInterval) async -> KoClient.Probe
    private(set) var state = State.idle
    private(set) var generation = 0
    private(set) var identity: String?
    private(set) var ssh: SSH?
    private var task: Task<Void, Never>?
    private var recovering: Task<Void, Never>?
    private var drain: Drain?
    private var alive = true
    private var directory: KoClient?
    private(set) var model: KoModel?
    private var promptDrafts: [PromptDraft.Key: PromptDraft] = [:]
    private var pendingRead: Int?
    private var attemptedStart = false
    var changed: () -> Void = {}
    var sessionsChanged: () -> Void = {}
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
        case .up(let endpoint), .down(_, .retrying(let endpoint)): endpoint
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
        if case .up(let endpoint) = state, directory == nil { dialDirectory(endpoint) }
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
        } catch {
            if let error = error as? KoError, let failure = TLSFailure(code: error.code, detail: error.detail) { security(failure) }
            else { publish(.down(reason: .unreachable(String(describing: error)), recovery: .stopped)) }
        }
    }

    private func directoryEvent(_ event: KoEvent) {
        switch event {
        case .welcome:
            attemptedStart = false
            if case .down(_, .retrying(let endpoint)) = state { publish(.up(endpoint)) }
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
            if let failure = TLSFailure(code: code, detail: message) { return security(failure) }
            if code == KO_ERR_REFUSED { return refused(message) }
            if code == KO_ERR_NO_SERVER, !attemptedStart { startServer() }
            if code == KO_ERR_SILENT { ssh?.master?.stop() }
        case .mismatch(let code, let server, let own): mismatch(code: code, server: server, own: own)
        default: break
        }
    }

    private func receiveDirectoryModel(_ model: KoModel) {
        let previous = self.model
        self.model = model
        if !promptDrafts.isEmpty {
            let valid = validDrafts()
            promptDrafts = promptDrafts.filter { key, _ in valid(key) }
        }
        if previous?.instance != model.instance || previous?.layout.layout.sessions.map(\.id) != model.layout.layout.sessions.map(\.id) || previous?.layout.layout.sessions.map(\.name) != model.layout.layout.sessions.map(\.name) { sessionsChanged() }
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
        if let testEndpoint { publish(.up(testEndpoint)); return }
        #endif
        task = Task { [self] in
            guard accepts(token) else { return }
            switch host {
            case .local:
                do throws(Failure) {
                    let socket = try await KoServer.launch(dir: serverDir)
                    guard accepts(token) else { return }
                    publish(.up(.unix(socket)))
                } catch {
                    guard accepts(token) else { return }
                    publish(.down(reason: .launch(error), recovery: .stopped))
                }
            case .tls(let host):
                guard let identities else { return publish(.security(.identity)) }
                do {
                    let loaded = try await Task.detached {
                        (try identities.load(host).certificate, try identities.name(for: host)?.value)
                    }.value
                    guard accepts(token) else { return }
                    identity = loaded.1
                    let endpoint = identities.endpoint(for: host, certificate: loaded.0)
                    let result = await probeTLS(endpoint, 20)
                    guard accepts(token) else { return }
                    switch result {
                    case .compatible: publish(.up(endpoint))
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
                    identity = opened.identity
                    publish(.up(.unix(opened.socket)))
                } catch {
                    guard accepts(token) else { return }
                    remoteFailed(error)
                }
            }
        }
    }

    func startServer() {
        guard alive, host == .local || ssh != nil else { return }
        attemptedStart = true
        let token = generation
        let endpoint = endpoint
        publish(.connecting(.start(endpoint)))
        task = Task { [self] in
            guard accepts(token) else { return }
            do throws(RemoteFailure) {
                if host == .local {
                    do throws(Failure) { _ = try await KoServer.launch(dir: serverDir) }
                    catch { throw .start(error.message) }
                } else if let ssh, let drain {
                    try await ssh.ensure(drain: drain)
                    ssh.publishAgent(drain: drain)
                }
                guard accepts(token) else { return }
                if let endpoint { publish(.up(endpoint)) }
            } catch {
                guard accepts(token) else { return }
                publish(.down(reason: .remote(error), recovery: endpoint.map(Recovery.retrying) ?? .stopped))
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
        generation += 1
        pendingRead = nil
        if let directory { unregister(directory); directory.close() }
        directory = nil
        model = nil
        attemptedStart = false
        clipboardPermission = [:]
        uploadPermission = .ask
        task?.cancel()
        task = nil
        recovering?.cancel()
        recovering = nil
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
    func close() { guard alive else { return }; alive = false; reset(); promptDrafts = [:] }

    #if KIDO_VISUAL || KIDO_STRESS
    #if KIDO_VISUAL
    var testPromptDrafts: [PromptDraft.Key: PromptDraft] {
        get { promptDrafts }
        set { promptDrafts = newValue }
    }
    var testDirectoryReads = 0
    var testEndpoint: KoEndpoint?
    var testDirectoryModel: KoModel? {
        get { model }
        set { if let newValue { receiveDirectoryModel(newValue) } }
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
