import XCTest
@testable import Kido

@MainActor func terminalContent(_ pane: PaneView, file: StaticString = #filePath, line: UInt = #line) throws -> PaneView.TerminalContent {
    let content: PaneView.TerminalContent? = switch pane.paneContent {
    case .terminal(let terminal): terminal
    case .page: nil
    }
    return try XCTUnwrap(content, "Expected a terminal pane", file: file, line: line)
}
