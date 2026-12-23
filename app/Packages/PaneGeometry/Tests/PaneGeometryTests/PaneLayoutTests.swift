import CoreGraphics
import Foundation
import KoModel
import Testing
@testable import PaneGeometry

@Test func sessionFloatLayoutOrdersByZWithoutTiledPanes() throws {
    let data = Data(#"[{"pane":"pane_3","x":3,"y":4,"cols":90,"rows":50,"z":1,"border":false,"title":""},{"pane":"pane_2","x":1,"y":2,"cols":20,"rows":6,"z":0,"border":true,"title":""}]"#.utf8)
    let floats = try JSONDecoder().decode([KoSchema.Float].self, from: data)
    let layout = Layout(floats: floats, active: PaneID(number: 3))
    #expect(layout.root.panes.map(\.id) == [PaneID(number: 2), PaneID(number: 3)])
    #expect(layout.root.panes.map(\.layer) == [.floating(z: 0), .floating(z: 1)])
    #expect(layout.root.panes.last?.geometry.width == 90)
    #expect(layout.root.panes.last?.active == true)
}

@Test func canonicalFloatPositionMovesWithoutChangingItsSize() {
    let layout = PaneLayout(viewport: CGRect(x: 0, y: 0, width: 824, height: 750), cell: CGSize(width: 8, height: 17), pixel: 1)
    let first = layout.frame(Geometry(x: 2, y: 0, width: 20, height: 10))
    let moved = layout.clamp(first)
    #expect(moved.minY == layout.floatingBounds.minY)
    #expect(moved.size == first.size)
    let wide = layout.frame(Geometry(x: 2, y: 2, width: 200, height: 10))
    let aligned = layout.clamp(wide)
    #expect(aligned.width == wide.width)
    #expect(aligned.minX == layout.floatingBounds.minX)
}

@Test(arguments: [CGFloat(1), CGFloat(0.5)])
func floatingGeometry(pixel: CGFloat) {
    let cell = CGSize(width: 8, height: 17)
    let g = Geometry(x: 10, y: 8, width: 20, height: 10)
    let root = Node.pane(Pane(id: PaneID(number: 0), index: 0,
        geometry: Geometry(x: 0, y: 0, width: 100, height: 40), active: true, layer: .tiled))
    let layout = PaneLayout(root: root, bounds: CGRect(x: 0, y: 0, width: 824, height: 750), cell: cell, pixel: pixel)
    let initial = layout.frame(g)
    let moved = initial.offsetBy(dx: 13.3, dy: 3.1)
    #expect(layout.clamp(moved) == moved)
    #expect(abs(moved.minX - initial.minX - 13.3) < 0.0001)
    #expect(layout.floatGeometry(initial) == g)
    let bordered = Geometry(x: g.x + 1, y: g.y + 1, width: g.width - 2, height: g.height - 2)
    let borderFrame = layout.frame(bordered)
    #expect(layout.floatGeometry(borderFrame) == bordered)
    #expect(borderFrame.minX == initial.minX + cell.width)
    #expect(borderFrame.minY == initial.minY + cell.height)
    #expect(borderFrame.width == initial.width - 2 * cell.width)
    #expect(borderFrame.height == initial.height - 2 * cell.height)
    for delta in [CGFloat(3.99), 4, 4.01] {
        let moved = initial.offsetBy(dx: delta, dy: 0)
        #expect(layout.floatGeometry(moved).x == g.x + (delta < 4 ? 0 : 1))
        var sized = initial
        sized.size.width += delta
        #expect(layout.floatGeometry(sized).width == g.width + (delta < 4 ? 0 : 1))
    }
    for delta in [CGFloat(8.49), 8.5, 8.51] {
        #expect(layout.floatGeometry(initial.offsetBy(dx: 0, dy: delta)).y == g.y + (delta < 8.5 ? 0 : 1))
        var sized = initial
        sized.size.height += delta
        #expect(layout.floatGeometry(sized).height == g.height + (delta < 8.5 ? 0 : 1))
    }
    let minimum = layout.frame(Geometry(x: 0, y: 0, width: 2, height: 2))
    #expect(layout.floatGeometry(minimum).width == 2 && layout.floatGeometry(minimum).height == 2)
    #expect(minimum.width == 2 * cell.width + layout.before.width + layout.after.width)
    #expect(minimum.height == 2 * cell.height + layout.before.height + layout.after.height)
    #expect(layout.floatGeometry(CGRect(x: initial.minX, y: initial.minY, width: 1, height: 1)).width == 2)
    #expect(layout.floatGeometry(CGRect(x: initial.minX, y: initial.minY, width: 1, height: 1)).height == 2)
    var right = initial
    right.size.width = 2000
    let clampedRight = layout.clamp(right, resizing: .right)
    #expect(clampedRight.minX == initial.minX)
    #expect(clampedRight.maxX == layout.floatingBounds.maxX)
    var bottom = initial
    bottom.size.height = 2000
    let clampedBottom = layout.clamp(bottom, resizing: .bottom)
    #expect(clampedBottom.minY == initial.minY)
    #expect(clampedBottom.maxY == layout.floatingBounds.maxY)
    let left = CGRect(x: -1000, y: initial.minY, width: initial.maxX + 1000, height: initial.height)
    let top = CGRect(x: initial.minX, y: -1000, width: initial.width, height: initial.maxY + 1000)
    #expect(layout.clamp(left, resizing: .left).maxX == initial.maxX)
    #expect(layout.clamp(left, resizing: .left).minX == layout.floatingBounds.minX)
    #expect(layout.clamp(top, resizing: .top).maxY == initial.maxY)
    #expect(layout.clamp(top, resizing: .top).minY == layout.floatingBounds.minY)
    #expect(layout.floatingBounds.contains(layout.clamp(initial.offsetBy(dx: 2000, dy: 2000))))
    #expect(initial.minX == layout.origin.x + 10 * cell.width - layout.before.width)
    #expect(initial.minY == layout.origin.y + 8 * cell.height - layout.before.height)
}

@Test(arguments: [CGSize(width: 563, height: 500), CGSize(width: 664, height: 560), CGSize(width: 664, height: 558), CGSize(width: 1281, height: 803)], [CGFloat(1), CGFloat(0.5)])
func paddedLayout(area: CGSize, pixel: CGFloat) {
    let cell = CGSize(width: 8, height: 17)
    func pane(_ id: UInt32, _ x: Int, _ y: Int, _ width: Int, _ height: Int) -> Node {
        .pane(Pane(id: PaneID(number: id), index: Int(id), geometry: Geometry(x: x, y: y, width: width, height: height), active: false, layer: .tiled))
    }
    let bounds = CGRect(origin: .zero, size: area)
    let client = PaneLayout(root: pane(0, 0, 0, 1, 1), bounds: bounds, cell: cell, pixel: pixel).client
    let cols = Int(client.width), rows = Int(client.height), left = (cols - 1) / 2, top = (rows - 1) / 2
    let root = Node.split(.topBottom, Geometry(x: 0, y: 0, width: cols, height: rows), [
        pane(0, 0, 0, cols, top),
        .split(.leftRight, Geometry(x: 0, y: top + 1, width: cols, height: rows - top - 1), [
            pane(1, 0, top + 1, left, rows - top - 1),
            pane(2, left + 1, top + 1, cols - left - 1, rows - top - 1),
        ]),
    ])
    let layout = PaneLayout(root: root, bounds: bounds, cell: cell, pixel: pixel)
    let frames = root.panes.map { layout.frame($0.geometry) }
    #expect(layout.grid(root.panes[0].geometry).maxX == layout.rightEdge)
    #expect(layout.grid(root.panes[1].geometry).maxX < layout.rightEdge)
    #expect(layout.grid(root.panes[2].geometry).maxX == layout.rightEdge)
    #expect(frames[0].minX == frames[1].minX)
    #expect(frames[0].maxX == frames[2].maxX)
    #expect(frames[0].maxY + pixel == frames[1].minY)
    #expect(frames[1].maxX + pixel == frames[2].minX)
    #expect(frames[1].maxY == frames[2].maxY)
    #expect(frames[0].minX >= PaneLayout.minimumMargin.width)
    #expect(layout.tiled(root.panes[0].geometry, alternate: false).chrome.minY == layout.topLine.maxY)
    #expect(frames[0].minX < PaneLayout.minimumMargin.width + cell.width / 2)
    #expect(PaneLayout.minimumMargin == CGSize(width: 4, height: 12))
    #expect(client.height == floor((area.height - pixel - 12) / cell.height))
    #expect(layout.origin.y == area.height - 12 - CGFloat(rows) * cell.height)
    #expect(layout.tiled(root.panes[0].geometry, alternate: false).insets.top == max(0, area.height - pixel - 12 - CGFloat(rows) * cell.height))
    #expect(layout.tiled(root.panes[0].geometry, alternate: false).insets.top >= 0)
    #expect(frames[0].minY == layout.origin.y - layout.before.height)
    #expect(layout.grid(root.panes[2].geometry).maxY == bounds.maxY - 12)
    #expect(frames[2].maxY == bounds.maxY - 12 + layout.after.height)
    #expect(layout.floatingBounds.maxY == bounds.maxY - 12)
    let collapsedBounds = CGRect(origin: .zero, size: CGSize(width: area.width + 236, height: area.height))
    let collapsed = PaneLayout(root: root, bounds: collapsedBounds, cell: cell, pixel: pixel)
    #expect(collapsed.client.height == client.height)
    #expect(collapsed.origin.y == layout.origin.y)
    #expect(abs(frames[0].minX - (bounds.maxX - frames[0].maxX)) <= pixel)
    for pane in root.panes {
        let grid = layout.grid(pane.geometry), frame = layout.frame(pane.geometry)
        #expect(grid.width == CGFloat(pane.geometry.width) * cell.width)
        #expect(grid.height == CGFloat(pane.geometry.height) * cell.height)
        #expect(abs(grid.midX - frame.midX) <= pixel / 2 && abs(grid.midY - frame.midY) <= pixel / 2)
        #expect((grid.minX / pixel).rounded() == grid.minX / pixel)
        #expect((grid.minY / pixel).rounded() == grid.minY / pixel)
        #expect((grid.width / pixel).rounded() == grid.width / pixel)
        #expect((grid.height / pixel).rounded() == grid.height / pixel)
        #expect(frame.contains(grid))
        let tiled = layout.tiled(pane.geometry, alternate: false)
        #expect(tiled.grid == grid)
        #expect(tiled.chrome.minX == (pane.geometry.x == 0 ? bounds.minX : frame.minX))
        #expect(tiled.chrome.maxX == (grid.maxX == layout.rightEdge ? bounds.maxX : frame.maxX))
        #expect(tiled.chrome.maxY == (grid.maxY == bounds.maxY - 12 ? bounds.maxY : frame.maxY))
        #expect(tiled.chrome.minY == max(layout.topLine.maxY, min(frame.minY, tiled.content.minY)))
        #expect(tiled.chrome.minY > bounds.minY)
    }
    let horizontal = layout.line(root.dividers[0], pixel: pixel)
    let vertical = layout.line(root.dividers[1], pixel: pixel)
    #expect(horizontal.height == pixel && horizontal.minY == frames[0].maxY)
    #expect(vertical.width == pixel && vertical.minX == frames[1].maxX)
    #expect((horizontal.minY / pixel).rounded() == horizontal.minY / pixel)
    #expect((vertical.minX / pixel).rounded() == vertical.minX / pixel)
    let sideBySide = Node.split(.leftRight, Geometry(x: 0, y: 0, width: cols, height: rows), [
        pane(0, 0, 0, left, rows), pane(1, left + 1, 0, cols - left - 1, rows),
    ])
    let stripDivider = layout.line(sideBySide.dividers[0], pixel: pixel)
    #expect(stripDivider.minY == layout.topLine.maxY)
    #expect(layout.topLine == CGRect(x: 0, y: 0, width: area.width, height: pixel))
    #expect(stripDivider.maxY == bounds.maxY - 12)
    #expect(stripDivider.minX == layout.frame(sideBySide.panes[0].geometry).maxX)
    let zoomed = pane(1, 0, 0, cols, rows)
    let zoom = PaneLayout(root: zoomed, bounds: bounds, cell: cell, pixel: pixel)
    let frame = zoom.frame(zoomed.panes[0].geometry)
    #expect(frame.minX == frames[0].minX && frame.maxX == frames[0].maxX)
    #expect(frame.minY == frames[0].minY && frame.maxY == frames[2].maxY)
    #expect(zoom.client == client)
    #expect(zoom.grid(zoomed.panes[0].geometry).maxX == zoom.rightEdge)
    #expect(layout.before.width + layout.after.width + pixel == cell.width)
    #expect(layout.before.height + layout.after.height + pixel == cell.height)
    if pixel == 0.5 {
        #expect(layout.before.width == 3.5 && layout.after.width == 4)
        #expect(layout.before.height == 8 && layout.after.height == 8.5)
    }
}

@Test(arguments: [CGFloat(1), CGFloat(0.5)])
func tiledPlacement(pixel: CGFloat) {
    let bounds = CGRect(x: 0, y: 0, width: 700, height: 572)
    let cell = CGSize(width: 8, height: 17)
    let g = Geometry(x: 0, y: 0, width: 80, height: 30)
    let top = Geometry(x: 0, y: 0, width: 80, height: 14)
    let interior = Geometry(x: 0, y: 15, width: 80, height: 15)
    let panes = [top, interior].enumerated().map { index, geometry in
        Node.pane(Pane(id: PaneID(number: UInt32(index)), index: index, geometry: geometry, active: true, layer: .tiled))
    }
    let layout = PaneLayout(root: .split(.topBottom, g, panes), bounds: bounds, cell: cell, pixel: pixel)
    let upper = layout.tiled(top, alternate: false), lower = layout.tiled(interior, alternate: false)
    #expect(upper.grid == layout.grid(top))
    #expect(upper.insets.top == 50 - pixel)
    #expect(upper.content.minY == pixel && upper.chrome.minY == pixel)
    #expect(upper.content.maxY == upper.grid.maxY + layout.after.height)
    #expect(upper.chrome.maxY == upper.grid.maxY + layout.after.height)
    #expect(upper.chrome.minX == bounds.minX && upper.chrome.maxX == bounds.maxX)
    #expect(upper.grid == CGRect(x: pixel == 1 ? 29 : 29.5, y: 50, width: 640, height: 238))
    #expect(lower.grid == CGRect(x: pixel == 1 ? 29 : 29.5, y: 305, width: 640, height: 255))
    #expect(lower.insets.top == layout.before.height && lower.insets.bottom == 12
        && lower.content.minY == lower.grid.minY - layout.before.height && lower.content.maxY == bounds.maxY)
    #expect(lower.chrome.minY == lower.grid.minY - layout.before.height)
    #expect(lower.grid.maxY == bounds.maxY - 12)
    #expect(lower.chrome.maxY == bounds.maxY)
    #expect(upper.insets.bottom == layout.after.height)
    let line = layout.line(Node.split(.topBottom, g, panes).dividers[0], pixel: pixel)
    #expect(upper.content.maxY == line.minY)
    #expect(lower.content.minY == line.maxY)
    #expect(layout.tiled(interior, alternate: true).insets == .init())
    #expect(layout.tiled(interior, alternate: true).content == lower.grid)
    let alternate = layout.tiled(top, alternate: true)
    #expect(alternate.insets.top == 0 && alternate.content == upper.grid)
    #expect(alternate.chrome.minY == pixel)
    let zoomRoot = Node.pane(Pane(id: PaneID(number: 0), index: 0, geometry: g, active: true, layer: .tiled))
    let zoom = PaneLayout(root: zoomRoot, bounds: bounds, cell: cell, pixel: pixel).tiled(g, alternate: false)
    #expect(zoom.insets.bottom == 12 && zoom.content.maxY == bounds.maxY)
    #expect(zoom.grid.maxY == bounds.maxY - 12)
    #expect(zoom.content.minY == pixel && zoom.chrome.maxY == bounds.maxY)
    for height in [CGFloat(400), 700] {
        let staleBounds = CGRect(x: 0, y: 0, width: 700, height: height)
        let stale = PaneLayout(root: zoomRoot, bounds: staleBounds, cell: cell, pixel: pixel)
        let result = stale.tiled(g, alternate: false)
        #expect(result.grid.maxY == height - 12)
        #expect(result.insets.top == max(0, result.grid.minY - pixel))
        #expect(result.chrome.maxY == height)
    }
}

@Test(arguments: [CGFloat(1), CGFloat(0.5), CGFloat(0.8)])
func titlebarBoundary(pixel: CGFloat) {
    let cell = CGSize(width: 8, height: 17)
    let g = Geometry(x: 0, y: 0, width: 80, height: 30)
    let root = Node.pane(Pane(id: PaneID(number: 0), index: 0, geometry: g, active: true, layer: .tiled))
    let exact = PaneLayout(root: root, bounds: CGRect(x: 0, y: 0, width: 700, height: 566), cell: cell, pixel: pixel)
    #expect(exact.client.height == 32)
    let fitting = Geometry(x: 0, y: 0, width: 80, height: Int(exact.client.height))
    #expect(PaneLayout(root: .pane(Pane(id: PaneID(number: 0), index: 0, geometry: fitting, active: true, layer: .tiled)), bounds: CGRect(x: 0, y: 0, width: 700, height: 566), cell: cell, pixel: pixel).grid(fitting).minY >= exact.topLine.maxY)
    for height in [CGFloat(522), 396] {
        let layout = PaneLayout(root: root, bounds: CGRect(x: 0, y: 0, width: 700, height: height), cell: cell, pixel: pixel)
        for alternate in [false, true] {
            let tiled = layout.tiled(g, alternate: alternate)
            #expect(tiled.chrome.minY == layout.topLine.maxY)
            #expect(tiled.insets.top == 0)
            #expect(tiled.grid.size == CGSize(width: 640, height: 510))
        }
        #expect(layout.clamp(layout.frame(g)).minY >= layout.topLine.maxY)
    }
}

@Test(arguments: [CGFloat(44), 52, 52.3], [CGFloat(1), 0.5])
func nativeHeaderBoundary(header: CGFloat, pixel: CGFloat) {
    let cell = CGSize(width: 8, height: 17)
    let bounds = CGRect(x: 0, y: header, width: 700, height: 700 - header)
    let g = Geometry(x: 0, y: 0, width: 80, height: 1)
    let root = Node.pane(Pane(id: PaneID(number: 0), index: 0, geometry: g, active: true, layer: .tiled))
    let layout = PaneLayout(root: root, bounds: bounds, cell: cell, pixel: pixel)
    #expect(layout.topLine.minY == ceil(header / pixel) * pixel)
    #expect(layout.topLine.height == pixel)
    #expect(layout.client.height == floor((floor(688 / pixel) * pixel - layout.topLine.maxY) / cell.height))
    #expect(layout.tiled(g, alternate: false).content.minY == layout.topLine.maxY)
    #expect(layout.floatingBounds.minY == layout.topLine.maxY)
    #expect(layout.grid(g).size == CGSize(width: 640, height: 17))
}

@Test func fractionalPointLayout() {
    paddedLayout(area: CGSize(width: 664, height: 558.5), pixel: 0.5)
}

@Test(arguments: [CGFloat(1), CGFloat(0.5), CGFloat(0.8)])
func pixelAlignedBottomMargin(pixel: CGFloat) {
    let cell = CGSize(width: 8, height: 16)
    for height in [CGFloat(802), 802.3, 803.2] {
        let rows = Int(floor((height - 12) / cell.height))
        let g = Geometry(x: 0, y: 0, width: 80, height: rows)
        let root = Node.pane(Pane(id: PaneID(number: 0), index: 0, geometry: g, active: true, layer: .tiled))
        let layout = PaneLayout(root: root, bounds: CGRect(x: 0, y: 0, width: 700, height: height), cell: cell, pixel: pixel)
        let grid = layout.grid(g), gap = height - grid.maxY
        let tiled = layout.tiled(g, alternate: false)
        #expect(abs(tiled.insets.bottom - gap) < 0.0001)
        #expect(abs(tiled.content.maxY - height) < 0.0001)
        #expect(layout.client.height == CGFloat(rows))
        #expect(gap >= 12 - 0.0001 && gap < 12 + pixel)
        #expect(abs(grid.minY / pixel - (grid.minY / pixel).rounded()) < 0.0001)
        let contentTop = grid.minY - layout.tiled(root.panes[0].geometry, alternate: false).insets.top
        #expect(abs(contentTop / pixel - (contentTop / pixel).rounded()) < 0.0001)
        #expect(layout.tiled(root.panes[0].geometry, alternate: false).insets.top >= 0)
        #expect(abs(layout.tiled(root.panes[0].geometry, alternate: false).insets.top - max(0, grid.minY - layout.topLine.maxY)) < 0.0001)
        #expect(abs(layout.floatingBounds.maxY - grid.maxY) < 0.0001)
        let fitting = Geometry(x: 0, y: 0, width: g.width, height: rows - 1)
        #expect(abs(layout.clamp(layout.frame(fitting).offsetBy(dx: 0, dy: 1000)).maxY - grid.maxY) < 0.0001)
    }
}

@Test func resizingHistoryStrip() {
    let cell = CGSize(width: 8, height: 17)
    for height in stride(from: CGFloat(400), through: 700, by: 0.5) {
        for rows in [Int(floor((height - 12) / cell.height)), 20, 40] {
            let g = Geometry(x: 0, y: 0, width: 80, height: rows)
            let root = Node.pane(Pane(id: PaneID(number: 0), index: 0, geometry: g, active: true, layer: .tiled))
            let layout = PaneLayout(root: root, bounds: CGRect(x: 0, y: 0, width: 700, height: height), cell: cell, pixel: 0.5)
            #expect(layout.client.height == floor((height - 0.5 - 12) / cell.height))
            #expect(layout.grid(g).maxY == height - 12)
            #expect(layout.tiled(root.panes[0].geometry, alternate: false).insets.top >= 0)
            if rows == Int(layout.client.height) {
                #expect(layout.tiled(root.panes[0].geometry, alternate: false).insets.top == max(0, height - 0.5 - 12 - CGFloat(rows) * cell.height))
            }
        }
    }
}

@Test func oversizedExternalLayoutClipsChromeWithoutChangingGrid() {
    let a = Node.pane(Pane(id: PaneID(number: 0), index: 0, geometry: Geometry(x: 0, y: 0, width: 20, height: 20), active: true, layer: .tiled))
    let b = Node.pane(Pane(id: PaneID(number: 1), index: 1, geometry: Geometry(x: 21, y: 0, width: 179, height: 20), active: false, layer: .tiled))
    let c = Node.pane(Pane(id: PaneID(number: 2), index: 2, geometry: Geometry(x: 0, y: 21, width: 200, height: 59), active: false, layer: .tiled))
    let root = Node.split(.topBottom, Geometry(x: 0, y: 0, width: 200, height: 80), [
        .split(.leftRight, Geometry(x: 0, y: 0, width: 200, height: 20), [a, b]), c,
    ])
    let bounds = CGRect(x: 0, y: 0, width: 400, height: 300)
    let layout = PaneLayout(root: root, bounds: bounds, cell: CGSize(width: 8, height: 17), pixel: 0.5)
    for pane in root.panes {
        let placed = layout.tiled(pane.geometry, alternate: false)
        #expect(placed.grid.width == CGFloat(pane.geometry.width) * 8)
        #expect(placed.grid.height == CGFloat(pane.geometry.height) * 17)
        #expect(placed.chrome.size.width >= 0 && placed.chrome.size.height >= 0)
        if !placed.chrome.isEmpty { #expect(bounds.contains(placed.chrome)) }
    }
    for divider in root.dividers {
        let line = layout.line(divider, pixel: 0.5)
        #expect(line.size.width >= 0 && line.size.height >= 0)
        if !line.isEmpty { #expect(bounds.contains(line)) }
    }
}

// The band of a runtime pane's stripe, in numbers. A 17pt cell at pixel 1 has an 8pt gap above an inner pane's
// grid and an 8pt gap below it; a window that is 353pt high has 20 rows and no slack above the root.
@Test func theBandOfARuntimePaneMovesTheGridOnlyAsFarAsItsGapIsShort() {
    let cell = CGSize(width: 8, height: 17)
    func pane(_ id: UInt32, _ y: Int, _ height: Int) -> Node {
        .pane(Pane(id: PaneID(number: id), index: Int(id), geometry: Geometry(x: 0, y: y, width: 40, height: height), active: false, layer: .tiled))
    }
    let bounds = CGRect(x: 0, y: 0, width: 400, height: 353)
    let rootOnly = Node.pane(Pane(id: PaneID(number: 0), index: 0, geometry: Geometry(x: 0, y: 0, width: 40, height: 20), active: false, layer: .tiled))
    let alone = PaneLayout(root: rootOnly, bounds: bounds, cell: cell, pixel: 1)
    #expect(alone.client.height == 20)
    let host = alone.tiled(Geometry(x: 0, y: 0, width: 40, height: 20), alternate: false)
    #expect(host.grid.minY == 1 && host.insets == .init(top: 0, bottom: 12) && host.content.minY == 1 && host.content.height == 352)
    let runtime = alone.tiled(Geometry(x: 0, y: 0, width: 40, height: 20), alternate: false, band: 3)
    #expect(runtime.grid.minY == 4, "no slack above the root: the grid moves down the whole band")
    #expect(runtime.insets == .init(top: 3, bottom: 9) && runtime.content == host.content && runtime.chrome == host.chrome)
    let alternate = alone.tiled(Geometry(x: 0, y: 0, width: 40, height: 20), alternate: true, band: 3)
    #expect(alternate.insets == .init() && alternate.content.minY == 4 && alternate.grid.minY == 4)

    let split = Node.split(.topBottom, Geometry(x: 0, y: 0, width: 40, height: 20), [pane(1, 0, 9), pane(2, 10, 10)])
    let layout = PaneLayout(root: split, bounds: bounds, cell: cell, pixel: 1)
    let below = Geometry(x: 0, y: 10, width: 40, height: 10)
    #expect(layout.tiled(below, alternate: false).insets.top == 8, "an inner pane has 8pt above its grid")
    #expect(layout.tiled(below, alternate: false, band: 3) == layout.tiled(below, alternate: false), "which is room enough for the band")
    #expect(layout.tiled(Geometry(x: 0, y: 0, width: 40, height: 9), alternate: false, band: 3).insets == .init(top: 3, bottom: 5), "the top pane of a split: no slack above it, 8pt below shortened by 3pt")
}

// Ghostty's smallest font is 1pt, which makes a cell about 2pt high. The band cannot fit above or below the grid of an
// inner pane then: the gaps are 0.5pt above and 1pt below at pixel 0.5, so the stripe covers 0.5pt of the first row.
// The band holds, with the lift taken from the gap below, for a cell of about 4pt or more.
@Test func theBandOfAnInnerPaneFitsOnlyForACellOfAboutFourPointsOrMore() {
    func gap(_ height: CGFloat) -> (above: CGFloat, lift: CGFloat) {
        func pane(_ id: UInt32, _ y: Int) -> Node {
            .pane(Pane(id: PaneID(number: id), index: Int(id), geometry: Geometry(x: 0, y: y, width: 40, height: 6), active: false, layer: .tiled))
        }
        let split = Node.split(.topBottom, Geometry(x: 0, y: 0, width: 40, height: 20), [pane(1, 0), pane(2, 7), pane(3, 14)])
        let layout = PaneLayout(root: split, bounds: CGRect(x: 0, y: 0, width: 100, height: 12 + 20 * height + 1), cell: CGSize(width: 1, height: height), pixel: 0.5)
        let middle = Geometry(x: 0, y: 7, width: 40, height: 6)
        let plain = layout.tiled(middle, alternate: false), banded = layout.tiled(middle, alternate: false, band: 3)
        return (plain.grid.minY - plain.chrome.minY, banded.grid.minY - plain.grid.minY)
    }
    #expect(gap(2) == (0.5, 1.0), "a 2pt cell: 0.5pt above and 1pt below: 1.5pt of the 3pt band")
    #expect(gap(4) == (1.5, 1.5), "a 4pt cell: 1.5pt above and the 1.5pt that is missing from below: the band fits")
    #expect(gap(17) == (8, 0))
}

@Test func theBandOfAFloatMovesItsGridOnlyAsFarAsItsMarginIsShort() {
    func grid(_ height: CGFloat, band: CGFloat) -> CGRect {
        PaneLayout(viewport: CGRect(x: 0, y: 0, width: 100, height: 100), cell: CGSize(width: 1, height: height), pixel: 0.5)
            .floatGrid(Geometry(x: 3, y: 2, width: 20, height: 6), band: band)
    }
    #expect(grid(17, band: 3) == CGRect(x: 0, y: 8, width: 20, height: 102))
    #expect(grid(4, band: 0) == CGRect(x: 0, y: 1.5, width: 20, height: 24))
    #expect(grid(4, band: 3) == CGRect(x: 0, y: 3, width: 20, height: 24))
    #expect(grid(2, band: 3) == CGRect(x: 0, y: 1.5, width: 20, height: 12), "a 2pt cell has only 1.5pt of margin")
}
