import Foundation

/// PCM16 little-endian, mono, 24 kHz.
enum PCM {
    static let rate = 24000.0

    static func seconds(_ pcm: Data) -> Double { Double(pcm.count / 2) / rate }
    static func silence(_ seconds: Double) -> Data { Data(count: Int(max(0, seconds) * rate) * 2) }

    /// Cuts a stream into windows of 20 ms.
    struct Windows {
        static let size = 480
        static let seconds = Double(size) / rate
        private var (sum, count) = (0.0, 0)

        /// The mean square of each window that this chunk completes, and the
        /// seconds from the chunk's start to the window's end.
        mutating func add(_ pcm: Data) -> [(square: Double, end: Double)] {
            pcm.withUnsafeBytes { raw in
                var windows: [(square: Double, end: Double)] = []
                for i in 0..<raw.count / 2 {
                    let x = Double(raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)) / 32768
                    sum += x * x
                    count += 1
                    guard count == Self.size else { continue }
                    windows.append((sum / Double(count), Double(i + 1) / rate))
                    (sum, count) = (0, 0)
                }
                return windows
            }
        }
    }
}

func ms(_ seconds: Double) -> Int { Int((seconds * 1000).rounded()) }
