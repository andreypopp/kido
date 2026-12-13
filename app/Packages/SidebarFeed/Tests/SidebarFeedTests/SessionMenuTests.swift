import Foundation
import Testing
import KoModel
@testable import SidebarFeed

@Test func sessionMenuOrderAndMarks() {
    let local = UUID(), remote = UUID(), loading = UUID()
    let instance = ServerInstance("same-instance")
    let id = SessionID(number: 7)
    let sessions = [SessionNodes(id: id, name: "work", nodes: [])]
    let directory = SessionMenuRow.Directory(instance: instance, sessions: sessions)
    let selected = SessionMenuRow.Target(place: local, instance: instance, session: id)
    let other = SessionMenuRow.Target(place: remote, instance: instance, session: id)
    #expect(sessionMenuRows(groups: [
        .init(id: local, place: .local, directory: directory),
        .init(id: remote, place: .remote("user@host"), directory: directory),
        .init(id: loading, place: .remote("loading"), directory: nil)
    ], selected: selected, elsewhere: [other]) == [
        .header(local, .local, .create),
        .session(selected, "work", presence: .selected),
        .header(remote, .remote("user@host"), .create),
        .session(other, "work", presence: .elsewhere),
        .header(loading, .remote("loading"), .connecting),
        .hostSeparator, .connectRemote, .separator, .command(.rename), .command(.close)
    ])
}

@Test func sessionMenuGroupsOpenBeforeStoppedInEachLocation() {
    let local = UUID(), remote = UUID(), instance = ServerInstance("fixture")
    let sessions: [SessionNodes] = [
        .closed(id: .init(number: 7), name: "first stopped"),
        .open(id: .init(number: 4), name: "first open", nodes: []),
        .closed(id: .init(number: 2), name: "second stopped"),
        .open(id: .init(number: 9), name: "second open", nodes: []),
    ]
    let directory = SessionMenuRow.Directory(instance: instance, sessions: sessions)
    let rows = sessionMenuRows(groups: [.init(id: local, place: .local, directory: directory), .init(id: remote, place: .remote("host"), directory: directory)], selected: nil, elsewhere: [])
    let targets = rows.compactMap { row -> SessionMenuRow.Target? in
        if case .session(let target, _, _, _) = row { target } else { nil }
    }
    #expect(targets == [local, remote].flatMap { place in
        [4, 9, 7, 2].map { SessionMenuRow.Target(place: place, instance: instance, session: .init(number: UInt32($0))) }
    })
}

@Test func sessionMenuWithoutSessions() {
    let local = UUID()
    #expect(sessionMenuRows(groups: [.init(id: local, place: .local, directory: nil)], selected: nil, elsewhere: []) == [
        .header(local, .local, .connecting), .hostSeparator, .connectRemote, .separator, .command(.rename), .command(.close)
    ])
    #expect(sessionMenuRows(groups: [.init(id: local, place: .local, directory: .init(instance: ServerInstance("empty"), sessions: []))], selected: nil, elsewhere: []) == [
        .header(local, .local, .create), .hostSeparator, .connectRemote, .separator, .command(.rename), .command(.close)
    ])
}
