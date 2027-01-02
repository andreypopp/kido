import AppKit

extension NSWindow {
    // Nil until AppKit has made the region.
    @MainActor func dragsWindow(at point: NSPoint) -> Bool? {
        typealias Create = @convention(c) (CFData) -> Unmanaged<CFTypeRef>?
        typealias Contains = @convention(c) (CFTypeRef, CGPoint) -> Bool
        let library = UnsafeMutableRawPointer(bitPattern: -2)
        guard let create = dlsym(library, "CGRegionCreateWithData"), let contains = dlsym(library, "CGRegionContainsPoint"),
              let data = perform(NSSelectorFromString("_lastDragRegionData"))?.takeUnretainedValue() as? Data,
              let region = unsafeBitCast(create, to: Create.self)(data as CFData)?.takeRetainedValue() else { return nil }
        return unsafeBitCast(contains, to: Contains.self)(region, point)
    }
}
