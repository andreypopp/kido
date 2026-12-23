import Foundation
import CoreGraphics

public struct PaneLayout: Equatable {
    public enum ResizeEdge {
        case left, right, top, bottom, topLeft, topRight, bottomLeft, bottomRight
        public var left: Bool { self == .left || self == .topLeft || self == .bottomLeft }
        public var right: Bool { self == .right || self == .topRight || self == .bottomRight }
        public var top: Bool { self == .top || self == .topLeft || self == .topRight }
        public var bottom: Bool { self == .bottom || self == .bottomLeft || self == .bottomRight }
    }
    public struct RenderInsets: Equatable, Sendable {
        public var top: CGFloat = 0
        public var bottom: CGFloat = 0
        public init(top: CGFloat = 0, bottom: CGFloat = 0) { self.top = top; self.bottom = bottom }
    }
    public struct TiledPlacement: Equatable {
        public let grid: CGRect
        public let content: CGRect
        public let chrome: CGRect
        public let insets: RenderInsets
    }
    public static let minimumMargin = CGSize(width: 4, height: 12)
    public let client: CGSize
    public let before: CGSize
    public let after: CGSize
    public let origin: CGPoint
    public let rightEdge: CGFloat
    private let cell: CGSize
    private let bounds: CGRect
    private let bottom: CGFloat
    public let topLine: CGRect
    private let rootTop: Int

    public init(root: Node, bounds: CGRect, cell: CGSize, pixel: CGFloat) {
        self.init(bounds: bounds, cell: cell, pixel: pixel, geometry: root.geometry)
    }

    public init(viewport bounds: CGRect, cell: CGSize, pixel: CGFloat) {
        self.init(bounds: bounds, cell: cell, pixel: pixel, geometry: nil)
    }

    private init(bounds: CGRect, cell: CGSize, pixel: CGFloat, geometry: Geometry?) {
        self.cell = cell
        self.bounds = bounds
        before = CGSize(width: floor((cell.width / pixel - 1) / 2) * pixel,
                        height: floor((cell.height / pixel - 1) / 2) * pixel)
        after = CGSize(width: cell.width - pixel - before.width, height: cell.height - pixel - before.height)
        topLine = CGRect(x: bounds.minX, y: ceil(bounds.minY / pixel) * pixel, width: bounds.width, height: pixel)
        bottom = floor((bounds.maxY - Self.minimumMargin.height) / pixel) * pixel
        client = CGSize(width: max(1, floor((bounds.width - 2 * Self.minimumMargin.width - cell.width + pixel) / cell.width)),
                        height: max(1, floor((bottom - topLine.maxY) / cell.height)))
        let g = geometry ?? Geometry(x: 0, y: 0, width: Int(client.width), height: Int(client.height))
        rootTop = g.y
        origin = CGPoint(
            x: bounds.minX + floor((bounds.width - CGFloat(g.width) * cell.width - before.width - after.width) / (2 * pixel)) * pixel + before.width,
            y: bottom - CGFloat(g.y + g.height) * cell.height)
        rightEdge = origin.x + CGFloat(g.x + g.width) * cell.width
    }

    public func grid(_ g: Geometry) -> CGRect {
        CGRect(x: origin.x + CGFloat(g.x) * cell.width, y: origin.y + CGFloat(g.y) * cell.height,
               width: CGFloat(g.width) * cell.width, height: CGFloat(g.height) * cell.height)
    }

    public func frame(_ g: Geometry) -> CGRect {
        let grid = grid(g)
        return CGRect(x: grid.minX - before.width, y: grid.minY - before.height,
                      width: grid.width + before.width + after.width, height: grid.height + before.height + after.height)
    }

    private func lift(_ band: CGFloat, gap: CGFloat, room: CGFloat) -> CGFloat { min(max(0, band - gap), max(0, room)) }

    // The grid of a float, relative to its frame.
    public func floatGrid(_ g: Geometry, band: CGFloat = 0) -> CGRect {
        CGRect(origin: CGPoint(x: before.width, y: before.height + lift(band, gap: before.height, room: after.height)), size: grid(g).size)
    }

    // `band` is the height at the chrome top that a runtime pane's stripe covers. The grid moves down
    // only as far as its gap above the chrome top lacks, by shifting the render insets: the content
    // frame, the chrome and the cell lattice stay as they are.
    public func tiled(_ g: Geometry, alternate: Bool, band: CGFloat = 0) -> TiledPlacement {
        var grid = grid(g)
        var chrome = frame(g)
        let left = g.x == 0 ? bounds.minX : chrome.minX
        let right = grid.maxX == rightEdge ? bounds.maxX : chrome.maxX
        chrome.origin.x = left
        chrome.size.width = right - left
        chrome.origin.y = max(topLine.maxY, g.y == rootTop ? topLine.maxY : chrome.minY)
        chrome.size.height = (grid.maxY == bottom ? bounds.maxY : min(grid.maxY + after.height, bounds.maxY)) - chrome.minY
        chrome = clip(chrome)
        let gap = max(0, grid.minY - chrome.minY)
        let lift = lift(band, gap: gap, room: chrome.maxY - grid.maxY)
        var insets = alternate ? RenderInsets() : RenderInsets(
            top: gap,
            bottom: grid.maxY == bottom ? bounds.maxY - grid.maxY : after.height)
        var content = CGRect(x: grid.minX, y: grid.minY - insets.top, width: grid.width, height: grid.height + insets.top + insets.bottom)
        if alternate {
            content.origin.y += lift
        } else {
            insets.top += lift
            insets.bottom = max(0, insets.bottom - lift)
        }
        grid.origin.y += lift
        return TiledPlacement(grid: grid, content: content, chrome: chrome, insets: insets)
    }

    public func floatGeometry(_ frame: CGRect) -> Geometry {
        Geometry(x: Int(((frame.minX + before.width - origin.x) / cell.width).rounded()),
                 y: Int(((frame.minY + before.height - origin.y) / cell.height).rounded()),
                 width: max(2, Int(((frame.width - before.width - after.width) / cell.width).rounded())),
                 height: max(2, Int(((frame.height - before.height - after.height) / cell.height).rounded())))
    }

    public var floatingBounds: CGRect {
        CGRect(x: origin.x - before.width, y: topLine.maxY,
               width: client.width * cell.width + before.width + after.width,
               height: max(0, bottom - topLine.maxY))
    }

    public func clamp(_ frame: CGRect, resizing edge: ResizeEdge? = nil) -> CGRect {
        let area = floatingBounds
        var r = frame
        if let edge {
            if edge.left { let x = max(area.minX, r.minX); r.size.width = r.maxX - x; r.origin.x = x }
            if edge.right { r.size.width = min(r.maxX, area.maxX) - r.minX }
            if edge.top { let y = max(area.minY, r.minY); r.size.height = r.maxY - y; r.origin.y = y }
            if edge.bottom { r.size.height = min(r.maxY, area.maxY) - r.minY }
        } else {
            r.origin.x = max(area.minX, min(r.minX, area.maxX - r.width))
            r.origin.y = max(area.minY, min(r.minY, area.maxY - r.height))
        }
        return r
    }

    private func clip(_ rect: CGRect) -> CGRect {
        guard rect.size.width > 0, rect.size.height > 0 else { return .zero }
        let area = CGRect(x: bounds.minX, y: topLine.maxY, width: bounds.width, height: max(0, bounds.maxY - topLine.maxY))
        let clipped = rect.intersection(area)
        return clipped.isNull ? .zero : clipped
    }

    public func line(_ divider: Divider, pixel: CGFloat) -> CGRect {
        let rect = grid(divider.geometry)
        if divider.direction == .leftRight {
            let top = divider.geometry.y == rootTop ? topLine.maxY : rect.minY - before.height
            return clip(CGRect(x: rect.minX + after.width, y: top, width: pixel,
                               height: min(rect.maxY + after.height, bottom) - top))
        }
        return clip(CGRect(x: rect.minX - before.width, y: rect.minY + after.height, width: rect.width + before.width + after.width, height: pixel))
    }
}
