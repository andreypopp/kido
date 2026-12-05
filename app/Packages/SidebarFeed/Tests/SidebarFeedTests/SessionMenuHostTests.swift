import Foundation
import Testing
import KoModel
@testable import SidebarFeed

@Test func sessionMenuHostAttemptsAndSuccess() {
    let local = UUID(), remote = UUID(), added = UUID()
    let directory = SessionMenuRow.Directory(instance: ServerInstance("server"), sessions: [])
    let groups: [SessionMenuRow.Group] = [
        .init(id: local, place: .local, directory: directory),
        .init(id: remote, place: .remote("user@devbox"), directory: directory)
    ]
    let tail: [SessionMenuRow] = [.connectRemote, .separator, .command(.rename), .command(.close)]
    for state in [SessionMenuRow.HostState.idle, .connecting, .failed("Connection timed out")] {
        #expect(sessionMenuRows(groups: groups, selected: nil, elsewhere: [], recent: [
            .init(key: "ssh:build-vm", name: "build-vm", state: state),
            .init(key: "ssh:staging", name: "staging", state: .idle)
        ]) == [.header(local, .local, .create), .header(remote, .remote("user@devbox"), .create), .hostSeparator,
               .host("ssh:build-vm", "build-vm", state), .host("ssh:staging", "staging", .idle)] + tail)
    }
    #expect(sessionMenuRows(groups: groups + [.init(id: added, place: .remote("ci@build-vm"), directory: directory)], selected: nil, elsewhere: [], recent: [.init(key: "ssh:staging", name: "staging", state: .idle)]) == [
        .header(local, .local, .create), .header(remote, .remote("user@devbox"), .create),
        .header(added, .remote("ci@build-vm"), .create), .hostSeparator, .host("ssh:staging", "staging", .idle)
    ] + tail)
}

@Test func sessionMenuOutageRetainsSessionsAndMarks() {
    let place = UUID(), instance = ServerInstance("server"), session = SessionID(number: 7)
    let target = SessionMenuRow.Target(place: place, instance: instance, session: session)
    let directory = SessionMenuRow.Directory(instance: instance, sessions: [.init(id: session, name: "api", nodes: [])])
    for state in [SessionMenuRow.HeaderState.recovering, .needsUser("The server refused this Mac")] {
        let control: SessionMenuRow.HeaderControl = state == .recovering ? .connecting : .reconnect("The server refused this Mac")
        #expect(sessionMenuRows(groups: [.init(id: place, place: .remote("user@devbox"), directory: directory, state: state)], selected: target, elsewhere: [target]) == [
            .header(place, .remote("user@devbox"), control),
            .session(target, "api", presence: .selected, availability: .outage),
            .hostSeparator, .connectRemote, .separator, .command(.rename), .command(.close)
        ])
    }
}
