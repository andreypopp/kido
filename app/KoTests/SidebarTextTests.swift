import AppKit
import XCTest
@testable import Kido

final class SidebarTextTests: XCTestCase {
    func testInkStaysAboveBaselineWithAFlippedTextMatrix() throws {
        let width = 64, height = 64, baseline = 32
        let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue))
        context.translateBy(x: 0, y: CGFloat(height))
        context.scaleBy(x: 1, y: -1)
        context.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: true)
        SidebarText("1", font: .monospacedSystemFont(ofSize: 20, weight: .regular)).draw(at: NSPoint(x: 16, y: baseline), color: .white)
        let pixels = try XCTUnwrap(context.data).assumingMemoryBound(to: UInt8.self)
        let inkRows = (0..<height).filter { row in
            (0..<width).contains { pixels[row * width + $0] > 0 }
        }
        XCTAssertFalse(inkRows.isEmpty)
        XCTAssertLessThan(try XCTUnwrap(inkRows.max()), baseline, "Text ink must stay above the baseline in the flipped bitmap")
    }
}
