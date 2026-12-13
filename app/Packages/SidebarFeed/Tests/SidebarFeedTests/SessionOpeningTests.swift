import Testing
import KoModel
@testable import SidebarFeed

@Test func greetingFailureKeepsItsNameUntilTheSelectedError() {
    var opening = SessionOpening()
    let session = SessionID(number: 7)
    opening.greeting(session: session, name: "saved")
    opening.sent(session: .init(number: 8), name: "other", request: 9)
    opening.disconnected()
    #expect(!opening.contains(.init(number: 8)))
    #expect(opening.selected(request: nil, session: nil) == nil)
    #expect(opening.contains(session))
    #expect(opening.selected(request: nil, session: nil, failed: true) == "saved")
    #expect(!opening.contains(session))
    opening.greeting(session: session, name: "saved")
    #expect(opening.selected(request: nil, session: session) == nil)
    #expect(!opening.contains(session))
    opening.sent(session: session, name: "saved", request: 9)
    #expect(opening.selected(request: 9, session: session, failed: true) == "saved")
}

@Test func openingEndsOnlyAtItsSelectedAndReportsFailure() {
    var opening = SessionOpening()
    let session = SessionID(number: 7)
    opening.sent(session: session, name: "work", request: 42)
    #expect(opening.contains(session))
    #expect(opening.selected(request: 41, session: session) == nil)
    #expect(opening.contains(session))
    #expect(opening.selected(request: 42, session: session) == nil)
    #expect(!opening.contains(session))
    opening.sent(session: session, name: "work", request: 43)
    #expect(opening.selected(request: 43, session: .init(number: 1)) == "work")
    #expect(!opening.contains(session))
    opening.sent(session: session, name: "work", request: 44)
    #expect(opening.selected(request: 44, session: nil) == "work")
    #expect(!opening.contains(session))
}
