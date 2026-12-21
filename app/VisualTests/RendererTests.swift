import AppKit
import Darwin
import GhosttyKit
import IOSurface
import KoClientKit
import QuickLookUI
import SnapshotTesting
import Synchronization
import PaneGeometry
import XCTest
import KoModel
@testable import Kido

private nonisolated func rendererTestWakeup(_: UnsafeMutableRawPointer?) {}

private nonisolated func rendererTestAction(_: ghostty_app_t, _: ghostty_target_s, _: ghostty_action_s) -> Bool { false }

private nonisolated func rendererTestReadClipboard(_: UnsafeMutableRawPointer?, _: ghostty_clipboard_e, _: UnsafeMutableRawPointer, _: UnsafePointer<UnsafePointer<CChar>>, _: Int, _: Bool) -> ghostty_clipboard_read_result_e {
    GHOSTTY_CLIPBOARD_READ_UNAVAILABLE
}

private nonisolated func rendererTestConfirmReadClipboard(_: UnsafeMutableRawPointer?, _: UnsafePointer<ghostty_clipboard_confirm_s>, _: UnsafeMutableRawPointer, _: ghostty_clipboard_request_e) {}

private nonisolated func rendererTestWriteClipboard(_: UnsafeMutableRawPointer?, _: ghostty_clipboard_e, _: UnsafePointer<ghostty_clipboard_content_s>, _: Int, _: Bool) -> ghostty_clipboard_write_result_e {
    GHOSTTY_CLIPBOARD_WRITE_OK
}

@MainActor final class RendererTests: VisualTestCase {
    private var runtime: GhosttyRuntime!
    private var config: URL!
    private var board: NSPasteboard!

    override func setUp() async throws {
        try await super.setUp()
        config = URL(fileURLWithPath: "/tmp/kido-renderer-\(UUID().uuidString).yaml")
        try "".write(to: config, atomically: true, encoding: .utf8)
        board = NSPasteboard(name: .init("kido-renderer-\(UUID().uuidString)"))
        runtime = try XCTUnwrap(GhosttyRuntime(configFile: config.path, pasteboard: board))
        PaneView.renderOffscreen = true
    }

    override func tearDown() async throws {
        runtime = nil
        board?.releaseGlobally()
        PaneView.renderOffscreen = false
        try? FileManager.default.removeItem(at: config)
    }

    private func probe<F>(_ name: String, _ type: F.Type) throws -> F {
        unsafeBitCast(try XCTUnwrap(dlsym(UnsafeMutableRawPointer(bitPattern: -2), name)), to: type)
    }

    private func makePane(windowed: Bool = false) throws -> (pane: PaneView, window: NSWindow?) {
        let pane = try XCTUnwrap(PaneView(runtime: runtime, pane: PaneID(number: 0), font: 13) { _ in })
        let window = windowed ? NSWindow(contentRect: pane.bounds, styleMask: .borderless, backing: .buffered, defer: false) : nil
        window?.isReleasedWhenClosed = false
        window?.contentView = pane
        pane.resize(cols: 80, rows: 24)
        return (pane, window)
    }

    private func drainAnimation(_ runtime: GhosttyRuntime) async throws {
        for _ in 0..<20 { ghostty_app_tick(runtime.app); try await Task.sleep(for: .milliseconds(10)) }
    }

    private func assertIdleCPU(_ ids: Set<UInt64>) async throws {
        let before = try rendererCPU(only: ids)
        try await Task.sleep(for: .seconds(3))
        let after = try rendererCPU(only: ids)
        XCTAssertEqual(after.count, before.count)
        XCTAssertLessThanOrEqual(after.cpu - before.cpu, 0.003, "no periodic renderer work (3ms CPU tolerance over 3s)")
    }

    private func rendererCPU(only ids: Set<UInt64>? = nil) throws -> (cpu: Double, count: Int) {
        var list: thread_act_array_t?
        var count: mach_msg_type_number_t = 0
        XCTAssertEqual(task_threads(mach_task_self_, &list, &count), KERN_SUCCESS)
        let threads = try XCTUnwrap(list)
        defer {
            for i in 0..<Int(count) { _ = mach_port_deallocate(mach_task_self_, threads[i]) }
            _ = vm_deallocate(mach_task_self_, vm_address_t(UInt(bitPattern: threads)), vm_size_t(Int(count) * MemoryLayout<thread_t>.stride))
        }
        var total = 0.0
        var renderers = 0
        for i in 0..<Int(count) {
            guard let pthread = pthread_from_mach_thread_np(threads[i]) else { continue }
            var name = [CChar](repeating: 0, count: 64)
            guard pthread_getname_np(pthread, &name, name.count) == 0,
                  name.withUnsafeBufferPointer({ String(cString: $0.baseAddress!) }) == "renderer" else { continue }
            if let ids {
                var identifier = thread_identifier_info_data_t()
                var identifierSize = mach_msg_type_number_t(MemoryLayout.size(ofValue: identifier) / MemoryLayout<integer_t>.size)
                let identified = withUnsafeMutablePointer(to: &identifier) {
                    $0.withMemoryRebound(to: integer_t.self, capacity: Int(identifierSize)) { thread_info(threads[i], thread_flavor_t(THREAD_IDENTIFIER_INFO), $0, &identifierSize) }
                }
                XCTAssertEqual(identified, KERN_SUCCESS)
                if !ids.contains(identifier.thread_id) { continue }
            }
            var info = thread_basic_info_data_t()
            var size = mach_msg_type_number_t(MemoryLayout.size(ofValue: info) / MemoryLayout<integer_t>.size)
            let status = withUnsafeMutablePointer(to: &info) {
                $0.withMemoryRebound(to: integer_t.self, capacity: Int(size)) { thread_info(threads[i], thread_flavor_t(THREAD_BASIC_INFO), $0, &size) }
            }
            XCTAssertEqual(status, KERN_SUCCESS)
            total += Double(info.user_time.seconds + info.system_time.seconds) + Double(info.user_time.microseconds + info.system_time.microseconds) / 1_000_000
            renderers += 1
        }
        return (total, renderers)
    }

    private func reload(_ text: String) throws {
        let changed = try XCTUnwrap(ghostty_config_clone(runtime.config))
        ghostty_config_load_string(changed, text, UInt(text.utf8.count), "/renderer-test")
        ghostty_config_finalize(changed)
        ghostty_app_update_config(runtime.app, changed)
        ghostty_config_free(changed)
    }

    private func flow(_ panes: [PaneView], steps: Int = 12) async throws {
        for step in 0..<steps {
            let screen = String(repeating: String(repeating: "ordinary output \(step) ", count: 4) + "\r\n", count: 24)
            for pane in panes { XCTAssertTrue(pane.feed(Data("\u{1b}[?25l\(screen)".utf8))) }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    // The program uploads an 8x8 image as t=s: the mirror refuses it, and only the fetched frame can show it.
    private static let imageProgram = """
    import _posixshmem, base64, mmap, os, sys, time
    pixels = bytearray()
    for y in range(8):
        for x in range(8):
            pixels += bytes([255, 0, 0, 255] if (x < 4) == (y < 4) else [0, 0, 255, 255]) if x != y else bytes([0, 255, 0, 255])
    name = "/ko-vt-%d" % (os.getpid() % 100000)
    descriptor = _posixshmem.shm_open(name, os.O_CREAT | os.O_EXCL | os.O_RDWR, mode=0o600)
    os.ftruncate(descriptor, len(pixels))
    memory = mmap.mmap(descriptor, len(pixels))
    memory[:] = bytes(pixels)
    memory.close()
    os.close(descriptor)
    sys.stdout.write("\\x1b[2J\\x1b[Habove\\r\\n")
    sys.stdout.write("\\x1b_Ga=T,i=1,t=s,f=32,s=8,v=8,c=16,r=8,q=2;%s\\x1b\\\\" % base64.b64encode(name.encode()).decode())
    sys.stdout.write("\\x1b[12;1Hbelow")
    sys.stdout.flush()
    time.sleep(3600)
    """

    func testImageContentHitUsesTopmostPlacementAndLinksWin() async throws {
        let (pane, host) = try makePane(windowed: true)
        defer { pane.dispose(); host?.close() }
        let red = Data([255, 0, 0, 255]).base64EncodedString()
        let blue = Data([0, 0, 255, 255]).base64EncodedString()
        XCTAssertTrue(pane.feed(Data(("\u{1b}[H\u{1b}_Ga=T,i=7,f=32,s=1,v=1,c=4,r=2,z=1,q=2;\(red)\u{1b}\\" +
            "\u{1b}[H\u{1b}_Ga=T,i=8,f=32,s=1,v=1,c=4,r=2,z=2,q=2;\(blue)\u{1b}\\").utf8)))
        await presentedFrame(pane, attempts: 5)
        let x = pane.cell.width / 2
        let y = pane.cell.height / 2
        var hit = ghostty_hit_s()
        XCTAssertEqual(ghostty_surface_content_at(try XCTUnwrap(pane.surface), x, y, &hit), GHOSTTY_SUCCESS)
        XCTAssertEqual(hit.kind, GHOSTTY_HIT_IMAGE)
        XCTAssertEqual(hit.image_id, 8)
        var image = ghostty_image_s()
        XCTAssertEqual(ghostty_surface_image_copy(try XCTUnwrap(pane.surface), &hit, &image), GHOSTTY_SUCCESS)
        XCTAssertEqual(image.width, 1)
        XCTAssertEqual(image.height, 1)
        XCTAssertEqual(image.data.map { Array(UnsafeBufferPointer(start: $0, count: image.len)) }, [0, 0, 255, 255])
        ghostty_image_free(&image)
        let green = Data([0, 255, 0, 255]).base64EncodedString()
        XCTAssertTrue(pane.feed(Data("\u{1b}_Ga=f,i=8,r=1,f=32,s=1,v=1,q=2;\(green)\u{1b}\\".utf8)))
        XCTAssertEqual(ghostty_surface_image_copy(try XCTUnwrap(pane.surface), &hit, &image), GHOSTTY_SUCCESS)
        XCTAssertEqual(image.data.map { Array(UnsafeBufferPointer(start: $0, count: image.len)) }, [0, 255, 0, 255])
        ghostty_image_free(&image)
        XCTAssertTrue(pane.feed(Data("\u{1b}[H\u{1b}_Ga=T,i=8,f=32,s=1,v=1,c=4,r=2,z=2,q=2;\(blue)\u{1b}\\".utf8)))
        XCTAssertNotEqual(ghostty_surface_image_copy(try XCTUnwrap(pane.surface), &hit, &image), GHOSTTY_SUCCESS)
        XCTAssertNil(image.data)
        await presentedFrame(pane, attempts: 5)
        var input = Data()
        pane.visualInput = { input.append($0) }
        XCTAssertTrue(pane.feed(Data("\u{1b}[?1000h\u{1b}[?1002h\u{1b}[?1006h".utf8)))
        let point = pane.convert(NSPoint(x: x, y: pane.bounds.height - y), to: nil)
        func event(_ type: NSEvent.EventType, _ location: NSPoint, _ mods: NSEvent.ModifierFlags) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: location, modifierFlags: mods, timestamp: 0,
                                           windowNumber: host!.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        }
        pane.mouseDown(with: try event(.leftMouseDown, point, [.shift, .command]))
        XCTAssertTrue(input.isEmpty)
        let dragged = NSPoint(x: point.x + 10, y: point.y)
        pane.mouseDragged(with: try event(.leftMouseDragged, dragged, [.shift, .command]))
        pane.mouseUp(with: try event(.leftMouseUp, dragged, [.shift, .command]))
        XCTAssertTrue(input.isEmpty)
        XCTAssertFalse(pane.hasSelection)
        pane.mouseDown(with: try event(.leftMouseDown, point, []))
        pane.mouseUp(with: try event(.leftMouseUp, point, []))
        try await wait("the ordinary mouse release", within: 3) { String(decoding: input, as: UTF8.self).hasSuffix("\u{1b}[<0;1;1m") }
        XCTAssertEqual(String(decoding: input, as: UTF8.self), "\u{1b}[<0;1;1M\u{1b}[<0;1;1m")
        XCTAssertTrue(pane.feed(Data("\u{1b}[H\u{1b}]8;;https://example.com\u{1b}\\X\u{1b}]8;;\u{1b}\\".utf8)))
        XCTAssertEqual(ghostty_surface_content_at(try XCTUnwrap(pane.surface), x, y, &hit), GHOSTTY_SUCCESS)
        XCTAssertEqual(hit.kind, GHOSTTY_HIT_LINK)
        XCTAssertTrue(pane.feed(Data("\u{1b}[H\u{1b}[2Khttps://example.com".utf8)))
        XCTAssertEqual(ghostty_surface_content_at(try XCTUnwrap(pane.surface), x, y, &hit), GHOSTTY_SUCCESS)
        XCTAssertEqual(hit.kind, GHOSTTY_HIT_LINK)
    }

    func testPreviewLinksUseTheFractionallyScrolledCellAndIgnoreTheBottomBand() async throws {
        let (pane, host) = try makePane(windowed: true)
        defer { pane.dispose(); host?.close() }
        var opened: [String] = []
        pane.onURL = { opened.append($0) }
        let first = "https://example.com/first", second = "https://example.com/second", last = "https://example.com/last"
        XCTAssertTrue(pane.feed(Data(("\u{1b}[H\u{1b}]8;;\(first)\u{1b}\\A\u{1b}]8;;\u{1b}\\\r\n" +
            "\u{1b}]8;;\(second)\u{1b}\\B\u{1b}]8;;\u{1b}\\\u{1b}[24;1H\u{1b}]8;;\(last)\u{1b}\\Z\u{1b}]8;;\u{1b}\\").utf8)))
        var bar = ghostty_surface_scrollbar_s()
        XCTAssertTrue(ghostty_surface_scrollbar(try XCTUnwrap(pane.surface), &bar))
        let size = ghostty_surface_size(try XCTUnwrap(pane.surface))
        var delta: Int64 = 0
        XCTAssertTrue(ghostty_surface_scroll_to_row_pixel_if_revision(try XCTUnwrap(pane.surface), bar.offset, Float(size.cell_height_px) / 2, bar.row_space_revision, &bar, &delta))
        await presentedFrame(pane, attempts: 5)
        XCTAssertTrue(ghostty_surface_open_link_at(try XCTUnwrap(pane.surface), pane.cell.width / 2, pane.cell.height * 0.75))
        try await wait("the scrolled link") { !opened.isEmpty }
        XCTAssertEqual(opened, [second])
        XCTAssertTrue(ghostty_surface_scroll_to_row_pixel_if_revision(try XCTUnwrap(pane.surface), bar.offset, 0, bar.row_space_revision, &bar, &delta))
        let content = try terminalContent(pane)
        var insets = content.renderInsets
        insets.bottom = 20
        content.setRenderInsets(insets, paneView: pane)
        await presentedFrame(pane, attempts: 5)
        var hit = ghostty_hit_s()
        XCTAssertEqual(ghostty_surface_content_at(try XCTUnwrap(pane.surface), pane.cell.width / 2, pane.cell.height * 24 + 5, &hit), GHOSTTY_SUCCESS)
        XCTAssertEqual(hit.kind, GHOSTTY_HIT_NONE)
        let point = pane.convert(NSPoint(x: pane.cell.width / 2, y: 5), to: nil)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [.shift, .command], timestamp: 0,
                                                       windowNumber: host!.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
            if type == .leftMouseDown { pane.mouseDown(with: event) } else { pane.mouseUp(with: event) }
        }
        XCTAssertTrue(ghostty_surface_open_link_at(try XCTUnwrap(pane.surface), pane.cell.width / 2, pane.cell.height / 2))
        try await wait("the link after the band click") { opened.last == first }
        XCTAssertEqual(opened, [second, first])
    }

    func testCommandClickUsesTheFractionallyScrolledCell() async throws {
        let (pane, host) = try makePane(windowed: true)
        defer { pane.dispose(); host?.close() }
        var opened: [String] = []
        pane.onURL = { opened.append($0) }
        let first = "https://example.com/first", second = "https://example.com/second"
        XCTAssertTrue(pane.feed(Data(("\u{1b}[H\u{1b}]8;;\(first)\u{1b}\\A\u{1b}]8;;\u{1b}\\\r\n" +
            "\u{1b}]8;;\(second)\u{1b}\\B\u{1b}]8;;\u{1b}\\").utf8)))
        var bar = ghostty_surface_scrollbar_s()
        XCTAssertTrue(ghostty_surface_scrollbar(try XCTUnwrap(pane.surface), &bar))
        let size = ghostty_surface_size(try XCTUnwrap(pane.surface))
        var delta: Int64 = 0
        XCTAssertTrue(ghostty_surface_scroll_to_row_pixel_if_revision(try XCTUnwrap(pane.surface), bar.offset, Float(size.cell_height_px) / 2, bar.row_space_revision, &bar, &delta))
        await presentedFrame(pane, attempts: 5)
        let plain = try XCTUnwrap(pane.renderedPixels)
        ghostty_surface_mouse_pos(try XCTUnwrap(pane.surface), pane.cell.width / 2, pane.cell.height * 1.25, GHOSTTY_MODS_SUPER)
        await presentedFrame(pane, attempts: 5)
        let highlighted = try XCTUnwrap(pane.renderedPixels)
        let image = try XCTUnwrap(pane.renderedImage)
        let changedRows = Set(plain.indices.filter { plain[$0] != highlighted[$0] }.map { $0 / (image.width * 4) })
        XCTAssertFalse(changedRows.isEmpty, "Command-hover must draw a link underline")
        let underlineBand = Int(Double(size.cell_height_px) * 1.15)..<Int(Double(size.cell_height_px) * 1.5)
        XCTAssertTrue(changedRows.allSatisfy { underlineBand.contains($0) }, "Only the visible second row's underline band must change: \(changedRows.sorted())")
        ghostty_surface_mouse_pos(try XCTUnwrap(pane.surface), pane.cell.width / 2, pane.cell.height * 0.75, GHOSTTY_MODS_SUPER)
        await presentedFrame(pane, attempts: 5)
        XCTAssertEqual(pane.renderedPixels, highlighted, "Both points cover the same drawn link row")
        _ = ghostty_surface_mouse_button(try XCTUnwrap(pane.surface), GHOSTTY_MOUSE_PRESS, GHOSTTY_MOUSE_LEFT, GHOSTTY_MODS_SUPER)
        _ = ghostty_surface_mouse_button(try XCTUnwrap(pane.surface), GHOSTTY_MOUSE_RELEASE, GHOSTTY_MOUSE_LEFT, GHOSTTY_MODS_SUPER)
        try await wait("the command-clicked link") { !opened.isEmpty }
        XCTAssertEqual(opened, [second])
    }

    func testImagePreviewKeepsItsFileWhenThePaneGoes() async throws {
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        let pane = try XCTUnwrap(PaneView(runtime: runtime, pane: PaneID(number: 0), font: 13) { _ in })
        owner.window.contentView = pane
        owner.window.makeFirstResponder(pane)
        defer {
            ImagePreview.shared.close()
            pane.dispose()
            owner.close()
        }
        pane.resize(cols: 80, rows: 24)
        let red = Data([255, 0, 0, 255]).base64EncodedString()
        XCTAssertTrue(pane.feed(Data("\u{1b}[H\u{1b}_Ga=T,i=7,f=32,s=1,v=1,c=4,r=2,q=2;\(red)\u{1b}\\".utf8)))
        await presentedFrame(pane, attempts: 5)
        var hit = ghostty_hit_s()
        XCTAssertEqual(ghostty_surface_content_at(try XCTUnwrap(pane.surface), pane.cell.width / 2, pane.cell.height / 2, &hit), GHOSTTY_SUCCESS)
        var image = ghostty_image_s()
        XCTAssertEqual(ghostty_surface_image_copy(try XCTUnwrap(pane.surface), &hit, &image), GHOSTTY_SUCCESS)
        defer { ghostty_image_free(&image) }
        let pixels = try XCTUnwrap(PreviewPixels(taking: &image))
        let prepared = await ImagePreview.shared.prepare(.pixels(pixels, id: hit.image_id))
        XCTAssertTrue(prepared)
        let panel = try XCTUnwrap(QLPreviewPanel.shared())
        XCTAssertTrue(owner.window.acceptsPreviewPanelControl(panel))
        owner.window.beginPreviewPanelControl(panel)
        XCTAssertTrue(panel.dataSource === ImagePreview.shared)
        XCTAssertTrue(panel.delegate === ImagePreview.shared)
        XCTAssertFalse(panel.isVisible || owner.window.isVisible || NSApp.isActive)
        let item = try XCTUnwrap(ImagePreview.shared.previewPanel(panel, previewItemAt: 0))
        let url = try XCTUnwrap(item.previewItemURL)
        pane.dispose()
        owner.window.contentView = NSView()
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
        XCTAssertEqual(ImagePreview.shared.numberOfPreviewItems(in: panel), 1)
        owner.window.endPreviewPanelControl(panel)
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
        owner.close()
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
        ImagePreview.shared.windowWillClose(Notification(name: NSWindow.willCloseNotification, object: panel))
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        XCTAssertFalse(panel.isVisible || owner.window.isVisible || NSApp.isActive)
    }

    func testQuickLookShowsThePanelOnlyAtItsFittedFrame() async throws {
        let window = OwnerWindow(contentRect: NSRect(x: 100, y: 100, width: 500, height: 300), styleMask: .titled, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { ImagePreview.shared.close(); window.close(); NSApp.setActivationPolicy(policy) }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        try await wait("owner key", within: 5) { NSApp.isActive && window.isKeyWindow }
        let panel = try XCTUnwrap(QLPreviewPanel.shared())
        let pdf = NSMutableData()
        var box = CGRect(x: 0, y: 0, width: 300, height: 400)
        let context = try XCTUnwrap(CGDataConsumer(data: pdf).flatMap { CGContext(consumer: $0, mediaBox: &box, nil) })
        context.beginPDFPage(nil); context.fill(CGRect(x: 10, y: 10, width: 100, height: 100)); context.endPDFPage(); context.closePDF()
        let wide = PreviewPixels(width: 800, height: 100, format: GHOSTTY_IMAGE_FORMAT_RGBA, data: Data(repeating: 200, count: 800 * 100 * 4))
        let cases: [(name: String, source: PreviewSource, fitted: ((NSRect) -> Bool)?)] = [
            ("image", .pixels(wide, id: 1), { $0.width > 2 * $0.height }),
            ("pdf", .file(pdf as Data, name: "page.pdf"), { $0.height > $0.width }),
            ("unknown type", .file(Data("bytes".utf8), name: "x.unknownext"), nil),
            ("corrupt png", .file(Data("not a png".utf8), name: "broken.png"), nil),
        ]
        for (name, source, fitted) in cases {
            let prepared = await ImagePreview.shared.prepare(source)
            XCTAssertTrue(prepared)
            var shown: [NSRect] = []
            func sample() { if panel.isVisible, panel.alphaValue > 0, shown.last != panel.frame { shown.append(panel.frame) } }
            ImagePreview.shared.open(panel)
            sample()
            try await wait("\(name) panel shown", within: 5) { sample(); return !shown.isEmpty }
            // Quick Look applies the fitted frame about 0.25 to 0.5 s after it shows a default frame.
            let late = Date().addingTimeInterval(1.5)
            while Date() < late { sample(); try await Task.sleep(nanoseconds: 2_000_000) }
            if let fitted {
                XCTAssertEqual(shown.count, 1, "\(name): the panel is visible only at one frame: \(shown)")
                XCTAssertTrue(shown.first.map(fitted) == true, "\(name): the frame has the preview's aspect: \(shown)")
            }
            ImagePreview.shared.close()
            XCTAssertEqual(panel.alphaValue, 1)
            try await wait("\(name) panel hidden", within: 5) { !panel.isVisible }
        }
    }

    func testPreviewSurvivesControlTransfersUntilEscape() async throws {
        let first = OwnerWindow(contentRect: NSRect(x: -20000, y: -20000, width: 800, height: 600), styleMask: .titled, backing: .buffered, defer: false)
        let second = OwnerWindow(contentRect: first.frame, styleMask: .titled, backing: .buffered, defer: false)
        first.isReleasedWhenClosed = false
        second.isReleasedWhenClosed = false
        let pane = try XCTUnwrap(PaneView(runtime: runtime, pane: PaneID(number: 0), font: 13) { _ in })
        first.contentView = pane
        first.makeFirstResponder(pane)
        let preview = ImagePreview.shared
        defer { preview.close(); pane.dispose(); first.close(); second.close() }
        let pixels = PreviewPixels(width: 1, height: 1, format: GHOSTTY_IMAGE_FORMAT_RGBA, data: Data([255, 0, 0, 255]))
        let prepared = await preview.prepare(.pixels(pixels, id: 7))
        XCTAssertTrue(prepared)
        let panel = try XCTUnwrap(QLPreviewPanel.shared())
        XCTAssertTrue(first.acceptsPreviewPanelControl(panel))
        XCTAssertTrue(second.acceptsPreviewPanelControl(panel))
        first.beginPreviewPanelControl(panel)
        let item = try XCTUnwrap(preview.previewPanel(panel, previewItemAt: 0))
        let url = try XCTUnwrap(item.previewItemURL)
        first.endPreviewPanelControl(panel)
        XCTAssertEqual(preview.numberOfPreviewItems(in: panel), 1)
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
        second.beginPreviewPanelControl(panel)
        XCTAssertTrue(panel.dataSource === preview)
        second.endPreviewPanelControl(panel)
        XCTAssertEqual(preview.numberOfPreviewItems(in: panel), 1)
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
        first.beginPreviewPanelControl(panel)
        XCTAssertTrue(panel.dataSource === preview)
        XCTAssertFalse(first.isVisible || second.isVisible || panel.isVisible || NSApp.isActive)
        let escape = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
                                                   windowNumber: panel.windowNumber, context: nil, characters: "\u{1b}",
                                                   charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53))
        XCTAssertTrue(preview.previewPanel(panel, handle: escape))
        XCTAssertEqual(preview.numberOfPreviewItems(in: panel), 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
    }

    func testARestoredImageIsVisible() async throws {
        let dir = try koServerDir()
        let script = dir + "/image.py"
        try Self.imageProgram.write(toFile: script, atomically: true, encoding: .utf8)
        _ = try await KoServer.launch(dir: dir)
        try await koMain(dir, pane: koPane("exec /usr/bin/python3 -I \(script)"))
        let client = try KoClient.connect(endpoint: .unix(dir + "/socket")) { _ in }
        addTeardownBlock { @MainActor in client.close() }
        try await wait("the pane's layout") { (try? client.model())?.panes.count == 1 }
        let window = try XCTUnwrap(try client.model().layout.layout.windows.first)
        guard case .leaf(let leaf) = window.tree else { return XCTFail("not a single pane window") }
        let pane = try XCTUnwrap(PaneView(runtime: runtime, pane: leaf.pane, font: 13))
        let host = NSWindow(contentRect: pane.bounds, styleMask: .borderless, backing: .buffered, defer: false)
        host.isReleasedWhenClosed = false
        host.contentView = pane
        addTeardownBlock { @MainActor in pane.dispose(); host.close() }
        pane.resize(cols: leaf.cols, rows: leaf.rows)
        pane.attach(client)
        try await wait("the program's output") { pane.visualText.contains("below") }
        try await wait("the image drawn") { pane.visualPendingImageFrames == 0 }
        let restores = pane.visualRestores
        try pane.koView?.resync()
        try await wait("the resync restored") { pane.visualRestores > restores }
        try await wait("the image fetched again") { pane.visualText.contains("below") && pane.visualPendingImageFrames == 0 }
        await presentedFrame(pane, attempts: 5)
        (try terminalContent(pane)).scroller.isHidden = true
        CATransaction.flush()
        let record = ProcessInfo.processInfo.environment["KIDO_VISUAL_RECORD"] == "1"
        if let failure = verifySnapshot(of: pane, as: .pixels, named: "restored", record: record),
           !record || !failure.hasPrefix("Record mode is on.") { XCTFail(failure) }
    }

    func testFailedSurfaceInitJoinsRendererAndReleasesAllocations() async throws {
        let view = NSView(frame: NSRect(x: 0, y: 0, width: 800, height: 600))
        var options = ghostty_surface_config_new()
        options.platform_tag = GHOSTTY_PLATFORM_MACOS
        options.platform = ghostty_platform_u(macos: ghostty_platform_macos_s(nsview: Unmanaged.passUnretained(view).toOpaque()))
        options.io_mode = GHOSTTY_SURFACE_IO_MANUAL_MIRROR
        var callbacks = ghostty_runtime_config_s(
            userdata: nil,
            supports_selection_clipboard: false,
            supports_paste_events: false,
            wakeup_cb: rendererTestWakeup,
            action_cb: rendererTestAction,
            read_clipboard_cb: rendererTestReadClipboard,
            confirm_read_clipboard_cb: rendererTestConfirmReadClipboard,
            write_clipboard_cb: rendererTestWriteClipboard,
            close_surface_cb: nil)
        let config = try XCTUnwrap(ghostty_config_clone(runtime.config))
        let initial = "cursor-style-blink = true\nfont-size = 6\n"
        ghostty_config_load_string(config, initial, UInt(initial.utf8.count), "/renderer-test")
        ghostty_config_finalize(config)
        defer { ghostty_config_free(config) }
        let app = try XCTUnwrap(ghostty_app_new(&callbacks, config))
        defer { ghostty_app_free(app) }
        var invalid = options
        invalid.platform = ghostty_platform_u(macos: ghostty_platform_macos_s(nsview: nil))
        XCTAssertNil(ghostty_surface_new(app, &invalid))
        let fault = try probe("kido_io_spawn_fault", (@convention(c) (Bool) -> UInt).self)
        invalid.platform = options.platform
        invalid.scale_factor = 0.25
        let allocationBytes = try probe("kido_renderer_allocation_bytes", (@convention(c) (Bool) -> UInt).self)
        let resetAllocations = try probe("kido_renderer_allocation_reset", (@convention(c) () -> Void).self)
        let threadsBeforeFailure = try rendererCPU().count
        // Warm the shared Metal device's storage pools before measuring surface allocations.
        for _ in 0..<2 {
            let failures = fault(true)
            let rejected = ghostty_surface_new(app, &invalid)
            XCTAssertEqual(fault(false), failures + 1, "IO spawn failed after a live named renderer was started")
            XCTAssertNil(rejected)
            XCTAssertEqual(try rendererCPU().count, threadsBeforeFailure, "failed constructor joins renderer before returning")
            if let rejected { ghostty_surface_free(rejected) }
        }
        XCTAssertGreaterThan(allocationBytes(true), 65536, "renderer performed allocating initial work before IO spawn failed")
        try await wait("renderer allocations released after failed constructor") { allocationBytes(false) <= 65536 }
        XCTAssertLessThanOrEqual(allocationBytes(false), 65536, "largest initial renderer allocation freed (64KiB residual allowance)")
        print("renderer fault: largest allocation=\(allocationBytes(true)), residual=\(allocationBytes(false)) bytes")
        resetAllocations()
    }

    func testWindowDisplayIDReachesNativeLink() async throws {
        let binding = try probe("kido_cv_display_binding", (@convention(c) () -> UInt64).self)
        let before = binding() >> 32
        let (pane, window) = try makePane(windowed: true)
        defer { pane.dispose(); window?.contentView = nil; window?.close() }
        let id = try XCTUnwrap(window?.screen?.displayID)
        try await wait("the window display reaches CoreVideo") { binding() >> 32 > before && UInt32(truncatingIfNeeded: binding()) == id }
    }

    func testOutputAndHiddenDiscardRecovery() async throws {
        let rendererThread = try probe("kido_renderer_thread", (@convention(c) (Bool) -> UInt64).self)
        _ = rendererThread(true)
        let (pane, window) = try makePane(windowed: true)
        defer { pane.dispose(); window?.contentView = nil; window?.close() }
        try await drainAnimation(runtime)
        var frames = 0
        let observation = observeFrames(try XCTUnwrap(pane.subviews.first?.layer)) { frames += 1 }
        let renderer = rendererThread(false)
        XCTAssertNotEqual(renderer, 0)
        let activeCPU = try rendererCPU(only: [renderer])
        XCTAssertEqual(activeCPU.count, 1, "sampling this pane's renderer thread")
        try await flow([pane], steps: 36)
        try await drainAnimation(runtime)
        XCTAssertGreaterThan(frames, 0, "ordinary output installs IOSurfaces without token requests")
        XCTAssertGreaterThan(try rendererCPU(only: [renderer]).cpu - activeCPU.cpu, 0.003, "active renderer CPU exceeds idle tolerance")
        for enabled in [false, true] {
            try reload("window-vsync = \(enabled)\n")
            let before = frames
            try await flow([pane])
            try await drainAnimation(runtime)
            XCTAssertGreaterThan(frames, before)
        }
        pane.isHidden = true
        let discarded = expectation(description: "hidden final frame discarded")
        pane.visualFrame { XCTAssertEqual($0, GHOSTTY_RENDER_PRESENTATION_DISCARDED); discarded.fulfill() }
        await fulfillment(of: [discarded], timeout: 5)
        pane.isHidden = false
        let recovered = expectation(description: "realization recovery")
        pane.visualFrame { XCTAssertEqual($0, GHOSTTY_RENDER_PRESENTATION_PRESENTED); recovered.fulfill() }
        await fulfillment(of: [recovered], timeout: 5)
        observation.invalidate()
    }

    private func feedKittyAnimation(_ pane: PaneView, z: Int) {
        let packets = ["a=T,i=1,f=24,s=1,v=1,c=8,r=4,q=2;/wAA", "a=f,i=1,f=24,s=1,v=1,z=\(z),q=2;AAD/", "a=a,i=1,r=1,z=\(z),s=3,v=1"]
        XCTAssertTrue(pane.feed(Data(("\u{1b}[?25l" + packets.map { "\u{1b}_G\($0)\u{1b}\\" }.joined()).utf8)))
    }

    private func kittyColour(_ pane: PaneView, layer: CALayer) -> Int? {
        guard let contents = layer.contents else { return nil }
        let surface = unsafeBitCast(contents as AnyObject, to: IOSurfaceRef.self)
        XCTAssertEqual(IOSurfaceGetBytesPerElement(surface), 4)
        guard IOSurfaceLock(surface, .readOnly, nil) == 0 else { XCTFail("lock image contents"); return nil }
        defer { _ = IOSurfaceUnlock(surface, .readOnly, nil) }
        let bytes = IOSurfaceGetBaseAddress(surface).assumingMemoryBound(to: UInt8.self)
        guard let terminal = pane.surface else { XCTFail("Expected a terminal surface"); return nil }
        let grid = ghostty_surface_size(terminal)
        var red = 0
        var blue = 0
        for y in stride(from: 0, to: min(IOSurfaceGetHeight(surface), Int(grid.cell_height_px) * 4), by: 8) {
            for x in stride(from: 0, to: min(IOSurfaceGetWidth(surface), Int(grid.cell_width_px) * 8), by: 8) {
                let offset = y * IOSurfaceGetBytesPerRow(surface) + x * 4
                if Int(bytes[offset + 2]) - Int(bytes[offset]) > 100 { red += 1 }
                if Int(bytes[offset]) - Int(bytes[offset + 2]) > 100 { blue += 1 }
            }
        }
        return red + blue > 0 ? (red > blue ? 1 : -1) : nil
    }

    func testAnimatedShaderKeepsKittyDeadlines() async throws {
        let shader = config.appendingPathExtension("glsl")
        try "void mainImage(out vec4 color, in vec2 position) { color = vec4(texture(iChannel0, position / iResolution.xy).rgb * 0.9 + vec3(0.05 + 0.05 * sin(iTime)), 1.0); }".write(to: shader, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: shader) }
        try reload("custom-shader = \(shader.path)\ncustom-shader-animation = always\n")
        let (pane, _) = try makePane()
        defer { pane.dispose() }
        try await drainAnimation(runtime)
        feedKittyAnimation(pane, z: 400)
        try await drainAnimation(runtime)
        var frames = 0
        var changes: [(time: Double, colour: Int)] = []
        let layer = try XCTUnwrap(pane.subviews.first?.layer)
        let observation = observeFrames(layer) {
            frames += 1
            if let colour = self.kittyColour(pane, layer: layer), changes.last?.colour != colour {
                changes.append((CACurrentMediaTime(), colour))
            }
        }
        defer { observation.invalidate() }
        try await wait("animated shader retains Kitty changes") { changes.count >= 4 }
        XCTAssertGreaterThan(frames, 12, "shader continues drawing between sparse Kitty updates")
        for interval in zip(changes.dropFirst(2), changes.dropFirst()).map({ $0.0.time - $0.1.time }) {
            XCTAssertEqual(interval, 0.4, accuracy: 0.18)
        }
    }

    func testSlowKittyAnimationDrawsOnlyAtDeadlines() async throws {
        let (pane, window) = try makePane(windowed: true)
        defer { pane.dispose(); window?.contentView = nil; window?.close() }
        window?.setFrameOrigin(NSPoint(x: -10000, y: -10000))
        window?.orderFront(nil)
        try await drainAnimation(runtime)
        let layer = try XCTUnwrap(pane.subviews.first?.layer)
        var frames = 0
        var changes: [(time: Double, colour: Int)] = []
        let observation = observeFrames(layer) {
            frames += 1
            if let colour = self.kittyColour(pane, layer: layer), changes.last?.colour != colour {
                changes.append((CACurrentMediaTime(), colour))
            }
        }
        defer { observation.invalidate() }
        feedKittyAnimation(pane, z: 250)
        try await wait("first Kitty frame") { !changes.isEmpty }
        let start = CACurrentMediaTime()
        let before = frames
        let changesBefore = changes.count
        try await wait("nine Kitty frame changes", within: 5) { changes.count >= changesBefore + 9 }
        let elapsed = CACurrentMediaTime() - start
        let draws = frames - before
        print("250ms Kitty animation: \(draws) draws in \(elapsed)s (\(Double(draws) / elapsed) draws/s)")
        XCTAssertLessThanOrEqual(draws, changes.count - changesBefore + 3, "no display-rate redraws between Kitty deadlines")
        let refresh = Double(window?.screen?.maximumFramesPerSecond ?? 60)
        for (previous, next) in zip(changes, changes.dropFirst()) {
            XCTAssertGreaterThanOrEqual(next.time - previous.time, 0.25 - 2 / refresh, "no early Kitty frame")
        }
    }

    func testIdleFocusedPaneWithoutCursorBlinkDoesNotBlink() async throws {
        let (pane, _) = try makePane()
        defer { pane.dispose() }
        ghostty_surface_set_focus(try XCTUnwrap(pane.surface), true)
        XCTAssertTrue(pane.feed(Data("\u{1b}[?25hhonk\r\n".utf8)))
        try await drainAnimation(runtime)
        var frames = 0
        let observation = observeFrames(try XCTUnwrap(pane.subviews.first?.layer)) { frames += 1 }
        defer { observation.invalidate() }
        try await Task.sleep(for: .milliseconds(1300))
        XCTAssertEqual(frames, 0, "blink off installs no frame over two blink intervals")
    }

    func testScrollerBurstUsesOneFadeDeadlineAndFlipsTheKnob() async throws {
        let delay = PaneScroller.fadeDelay
        PaneScroller.fadeDelay = 0.05
        defer { PaneScroller.fadeDelay = delay }
        let scroller = PaneScroller()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 12, height: 400), styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = scroller
        window.setFrameOrigin(NSPoint(x: -10000, y: -10000))
        window.orderFront(nil)
        defer { window.contentView = nil; window.close() }
        scroller.update(history: 1000, rows: 40, offset: 1000, alternate: false)
        let bottom = try knobRows(scroller)
        XCTAssertNil(scroller.layer?.contents, "the knob layer needs no backing store")
        XCTAssertFalse(bottom.isEmpty, "the flipped scroller renders its knob")
        XCTAssertGreaterThan(bottom.min() ?? 0, 360, "the live bottom is at the bottom of the flipped view")
        scroller.update(history: 1000, rows: 40, offset: 0, alternate: false)
        let top = try knobRows(scroller)
        XCTAssertFalse(top.isEmpty)
        XCTAssertLessThan(top.max() ?? 400, 40, "the oldest history is at the top of the flipped view")
        for step in 0..<200 {
            scroller.update(history: 1000, rows: 40, offset: 100 + Double(step) / 10, alternate: false)
            scroller.reveal()
        }
        XCTAssertEqual(scroller.visualFadeArmings, 1, "a scroll burst arms one fade deadline, not one timer per event")
        let knob = try XCTUnwrap(scroller.layer?.sublayers?.first)
        XCTAssertEqual(knob.frame.origin.y, 47.0824, accuracy: 0.001, "the burst leaves the knob at the latest geometry")
        XCTAssertEqual(scroller.alphaValue, 1)
        try await wait("the fade starts after the burst") { scroller.alphaValue == 0 }
        scroller.reveal()
        XCTAssertEqual(scroller.alphaValue, 1, "a reveal during the fade restores the scroller")
        scroller.update(history: 1000, rows: 40, offset: 500, alternate: true)
        XCTAssertEqual(knob.frame.origin.y, 47.0824, accuracy: 0.001, "a hidden scroller does not commit its knob")
        scroller.update(history: 1000, rows: 40, offset: 500, alternate: false)
        XCTAssertEqual(knob.frame.origin.y, 190, accuracy: 0.001, "the shown scroller commits the current knob")
    }

    private func knobRows(_ scroller: PaneScroller) throws -> [Int] {
        let width = Int(scroller.bounds.width), height = Int(scroller.bounds.height)
        let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                              bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.setFillColor(NSColor.clear.cgColor)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        if scroller.isFlipped {
            context.translateBy(x: 0, y: CGFloat(height))
            context.scaleBy(x: 1, y: -1)
        }
        scroller.layer!.render(in: context)
        let image = NSBitmapImageRep(cgImage: try XCTUnwrap(context.makeImage()))
        return (0..<height).filter { y in
            (0..<width).contains { x in (image.colorAt(x: x, y: y)?.alphaComponent ?? 0) > 0.05 }
        }
    }

    func testScrollbarActionSkipsRefreshWhileAppOwnsTarget() async throws {
        let (pane, _) = try makePane()
        defer { pane.dispose() }
        let output = (0..<300).map { "line \($0)\r\n" }.joined()
        XCTAssertTrue(pane.feed(Data(output.utf8)))
        try await drain(runtime)
        pane.requestScroll(10)
        try await wait("the app owns the scroll target") { pane.scrollTarget != nil }
        try await drain(runtime)
        let owned = pane.visualScrollerRefreshes
        try await scrollbar(pane)
        XCTAssertEqual(pane.visualScrollerRefreshes, owned,
                       "the app tick does not refresh a scroller whose target the app owns")
        pane.clearScrollTarget()
        XCTAssertNil(pane.scrollTarget)
        try await drain(runtime)
        let released = pane.visualScrollerRefreshes
        try await scrollbar(pane)
        try await wait("the captured scrollbar reaches main") { pane.visualScrollerRefreshes > released }
    }

    private func scrollbar(_ pane: PaneView) async throws {
        var target = ghostty_target_s()
        target.tag = GHOSTTY_TARGET_SURFACE
        target.target.surface = pane.surface
        var action = ghostty_action_s()
        action.tag = GHOSTTY_ACTION_SCROLLBAR
        XCTAssertTrue(GhosttyRuntime.action(ghostty_surface_app(try XCTUnwrap(pane.surface)), target, action))
        await mainQueueFence()
        await mainQueueFence()
    }

    func testThirtyTwoOffscreenSurfacesStayIdleAfterChurn() async throws {
        let rendererThread = try probe("kido_renderer_thread", (@convention(c) (Bool) -> UInt64).self)
        var fixtures: [(pane: PaneView, renderer: UInt64)] = []
        var frames = 0
        var observations: [NSKeyValueObservation] = []
        for index in 0..<40 {
            _ = rendererThread(true)
            let pane = try XCTUnwrap(PaneView(runtime: runtime, pane: PaneID(number: UInt32(index)), font: 13) { _ in })
            observations.append(observeFrames(try XCTUnwrap(pane.subviews.first?.layer)) { frames += 1 })
            pane.resize(cols: 20, rows: 5)
            XCTAssertTrue(pane.feed(Data("\u{1b}[?25lchurn \(index)\r\n".utf8)))
            fixtures.append((pane, rendererThread(false)))
            if fixtures.count > 32 { fixtures.removeFirst().pane.dispose() }
        }
        try await drainAnimation(runtime)
        var panes = fixtures.map(\.pane)
        let ids = Set(fixtures.map(\.renderer))
        XCTAssertEqual(ids.count, 32)
        XCTAssertFalse(ids.contains(0))
        let activeCPU = try rendererCPU(only: ids)
        XCTAssertEqual(activeCPU.count, panes.count)
        let activeFrames = frames
        try await flow(panes, steps: 36)
        try await drainAnimation(runtime)
        XCTAssertGreaterThan(frames, activeFrames)
        XCTAssertGreaterThan(try rendererCPU(only: ids).cpu - activeCPU.cpu, 0.003, "active renderer CPU exceeds idle tolerance")
        // Ghostty's compression delay is 250ms.
        try await Task.sleep(for: .milliseconds(500))
        let idleFrames = frames
        try await assertIdleCPU(ids)
        XCTAssertEqual(frames, idleFrames)
        observations.forEach { $0.invalidate() }
        for pane in panes { pane.dispose() }
        panes.removeAll()
        fixtures.removeAll()
        await mainQueueFence()
    }
}
