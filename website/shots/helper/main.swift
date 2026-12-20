import Foundation
// Serves capture requests of /tmp/kido-shots/req: NAME.req holds "<window id> <output path>".
let dir = "/tmp/kido-shots/req"
let fm = FileManager.default
while !fm.fileExists(atPath: dir + "/quit") {
    for name in (try? fm.contentsOfDirectory(atPath: dir)) ?? [] where name.hasSuffix(".req") {
        let path = dir + "/" + name
        guard let text = try? String(contentsOfFile: path, encoding: .utf8) else { continue }
        try? fm.removeItem(atPath: path)
        let parts = text.split(separator: " ", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard parts.count == 2, UInt32(parts[0]) != nil, parts[1].hasPrefix("/tmp/kido-shots/out/") else { continue }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        p.arguments = ["-x", "-l" + parts[0], parts[1]]
        let pipe = Pipe(); p.standardError = pipe; p.standardOutput = pipe
        try? p.run(); p.waitUntilExit()
        let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        try? "\(p.terminationStatus) \(out)".write(toFile: path.replacingOccurrences(of: ".req", with: ".done"), atomically: true, encoding: .utf8)
    }
    usleep(150_000)
}
try? fm.removeItem(atPath: dir + "/quit")
