import Testing
import KoModel
@testable import SidebarFeed

@Test func sessionMenuOrderAndMarks() {
    let first = SessionID(number: 7), second = SessionID(number: 2), third = SessionID(number: 9)
    let sessions = [SessionNodes(id: first, name: "work", nodes: []),
                    SessionNodes(id: second, name: "main", nodes: []),
                    SessionNodes(id: third, name: "other", nodes: [])]
    let owners = [first, first, third]
    #expect(sessionMenuRows(place: .local, sessions: sessions, selected: first, elsewhere: Set(owners)) == [
        .header(.local),
        .session(first, "work", checked: true, elsewhere: true),
        .session(second, "main", checked: false, elsewhere: false),
        .session(third, "other", checked: false, elsewhere: true),
        .separator, .command(.rename), .command(.close)
    ])
    #expect(sessionMenuRows(place: .remote("user@host"), sessions: sessions, selected: second, elsewhere: []) == [
        .header(.remote("user@host")),
        .session(first, "work", checked: false, elsewhere: false),
        .session(second, "main", checked: true, elsewhere: false),
        .session(third, "other", checked: false, elsewhere: false),
        .separator, .command(.rename), .command(.close)
    ])
}

@Test func sessionMenuWithoutSessions() {
    #expect(sessionMenuRows(place: .local, sessions: [], selected: nil, elsewhere: []) == [
        .header(.local), .separator, .command(.rename), .command(.close)
    ])
}
