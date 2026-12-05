import Foundation
import Testing
import KoModel
@testable import SidebarFeed

@Test func sessionMenuOffersNewWindowsOnlyForUnshownSessions() {
    let place = UUID(), instance = ServerInstance("server")
    let sessions = (1...3).map { SessionNodes(id: SessionID(number: UInt32($0)), name: "s\($0)", nodes: []) }
    let targets = sessions.map { SessionMenuRow.Target(place: place, instance: instance, session: $0.id) }
    for state in [SessionMenuRow.HeaderState.ready, .recovering, .needsUser("Refused")] {
        let rows = sessionMenuRows(groups: [.init(id: place, place: .local, directory: .init(instance: instance, sessions: sessions), state: state)], selected: targets[0], elsewhere: [targets[1]])
        let presence = rows.compactMap { row -> SessionMenuRow.Presence? in
            if case .session(_, _, let presence, _) = row { presence } else { nil }
        }
        #expect(presence == [.selected, .elsewhere, .unshown])
        #expect(presence.map(\.offersNewWindow) == [false, false, true])
    }
}
