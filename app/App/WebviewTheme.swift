import AppKit

@MainActor enum WebviewTheme {
    struct Payload: Codable, Equatable {
        struct Cell: Codable, Equatable { let width: CGFloat; let height: CGFloat }
        let pane: String
        let theme: [String: String]
        let cell: Cell
    }

    static func data(_ pane: PaneView) -> Payload {
        let runtime = pane.runtime
        func rgb(_ color: NSColor) -> String {
            let value = color.usingColorSpace(.sRGB)!
            let components = "\(Int(value.redComponent * 255)),\(Int(value.greenComponent * 255)),\(Int(value.blueComponent * 255))"
            return value.alphaComponent == 1 ? "rgb(\(components))" : "rgba(\(components),\(value.alphaComponent))"
        }
        let colors = runtime.webviewColors
        let family = (runtime.values.font.family ?? GhosttyRuntime.systemFontFamily)
            .replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
        let scale = CGFloat(runtime.values.webview.fontScale)
        let cell = Payload.Cell(width: pane.cell.width * scale, height: pane.cell.height * scale)
        var properties = ["--ko-bg": rgb(pane.paperColor), "--ko-fg": rgb(runtime.foreground), "--ko-cursor": rgb(colors.cursor),
                          "--ko-selection-bg": rgb(colors.selectionBackground), "--ko-selection-fg": rgb(colors.selectionForeground),
                          "--ko-font-family": "\"\(family)\", monospace",
                          "--ko-font-size": "\(CGFloat(pane.font) * scale)px", "--ko-cell-width": "\(cell.width)px", "--ko-cell-height": "\(cell.height)px",
                          "--ko-appearance": runtime.background.isDark ? "dark" : "light",
                          "--ko-inset-top": "0px", "--ko-header-height": "\(Chrome.paneHeaderHeight)px"]
        for (index, color) in colors.palette.enumerated() { properties["--ko-color-\(index)"] = rgb(color) }
        return Payload(pane: pane.pane.description, theme: properties, cell: cell)
    }

    static func script(_ pane: PaneView) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        let json = String(data: try! encoder.encode(data(pane)), encoding: .utf8)!
        return "(()=>{const ko=Object.assign(window.ko??={},\(json));ko.preview=(url)=>window.__koPreview(new URL(url,location.href).href);ko.focus=(pane)=>window.__koFocus(pane);ko.reportRecord=()=>window.__koReportRecord();window.ko=ko;const apply=()=>{for(const [k,v] of Object.entries(ko.theme))document.documentElement.style.setProperty(k,v)};if(document.documentElement)apply();else {const observer=new MutationObserver(()=>{if(document.documentElement){apply();observer.disconnect()}});observer.observe(document,{childList:true,subtree:true})}})()"
    }

}
