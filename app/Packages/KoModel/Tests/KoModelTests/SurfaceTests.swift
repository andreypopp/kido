import Foundation
import Testing
@testable import KoModel

@Test func terminalSurfaceWithoutWebview() throws {
    let surface = try JSONDecoder().decode(KoSchema.Surface.self, from: Data(#"{"type":"terminal"}"#.utf8))
    switch surface {
    case .terminal(let terminal): #expect(terminal.webview == nil)
    case .page: Issue.record("Expected a terminal surface")
    }
}
