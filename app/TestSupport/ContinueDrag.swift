import AppKit
@testable import Kido

extension WindowView {
    func continueDrag(_ event: NSEvent) {
        if event.type == .leftMouseUp { mouseUp(with: event) } else { mouseDragged(with: event) }
    }
}
