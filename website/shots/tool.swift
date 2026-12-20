import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

// tool windows PID: one line "id x y width height" for each on-screen window of PID, in points.
// tool locked: exit 1 when the screen is locked.
// tool compose MAIN FLOAT DX DY OUT: paste FLOAT onto MAIN, DX,DY points from the top left of MAIN's window.
let a = CommandLine.arguments
switch a.count > 1 ? a[1] : "" {
case "windows":
    let pid = Int(a[2])!
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as! [[String: Any]]
    for w in list where (w[kCGWindowOwnerPID as String] as? Int) == pid && (w[kCGWindowLayer as String] as? Int) == 0 {
        let b = w[kCGWindowBounds as String] as! [String: Any]
        print(w[kCGWindowNumber as String]!, b["X"]!, b["Y"]!, b["Width"]!, b["Height"]!)
    }
case "locked":
    let session = CGSessionCopyCurrentDictionary() as? [String: Any]
    exit(session?["CGSSessionScreenIsLocked"] as? Bool == true ? 1 : 0)
case "compose":
    func load(_ p: String) -> CGImage { CGImageSourceCreateImageAtIndex(CGImageSourceCreateWithURL(URL(fileURLWithPath: p) as CFURL, nil)!, 0, nil)! }
    let main = load(a[2]), float = load(a[3]), dx = Double(a[4])!, dy = Double(a[5])!
    let w = main.width, h = main.height
    let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    ctx.draw(main, in: CGRect(x: 0, y: 0, width: w, height: h))
    let px = ctx.data!.bindMemory(to: UInt8.self, capacity: w * h * 4)
    // The capture has the window's shadow around it: the window starts at the first opaque pixel.
    func alpha(_ x: Int, _ y: Int) -> UInt8 { px[((h - 1 - y) * w + x) * 4 + 3] }
    var top = 0; while top < h && alpha(w / 2, top) < 255 { top += 1 }
    var left = 0; while left < w && alpha(left, h / 2) < 255 { left += 1 }
    let x = Double(left) + dx * 2, y = Double(top) + dy * 2
    ctx.draw(float, in: CGRect(x: x, y: Double(h) - y - Double(float.height), width: Double(float.width), height: Double(float.height)))
    let out = CGImageDestinationCreateWithURL(URL(fileURLWithPath: a[6]) as CFURL, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(out, ctx.makeImage()!, nil)
    exit(CGImageDestinationFinalize(out) ? 0 : 1)
default:
    FileHandle.standardError.write("usage: tool windows PID | locked | compose MAIN FLOAT DX DY OUT\n".data(using: .utf8)!)
    exit(2)
}
