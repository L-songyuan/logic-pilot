import Foundation

extension StudioPCM {
    // Only the MCP-side hearing cache can supply _wave. Never accept remote
    // references, alternative filenames or raw class-info from public tools.
    static func excerpt(_ a: Obj, maximum: Double) throws -> StudioPCM {
        let start = a.number("start") ?? 0
        let seconds = a.number("seconds") ?? maximum
        guard start >= 0 && seconds > 0 && seconds <= maximum else {
            throw Problem("excerpt_range", "Select a bounded window.")
        }
        if a["_wave"] == nil {
            return try read(
                a.require("path"), start: start, seconds: seconds, maxFrames: min(12_000_000, Int(maximum * 192000)))
        }
        guard a["path"] == nil, let wav = Data(base64Encoded: a.str("_wave")), wav.count >= 48,
            wav.count <= 11_520_044,
            studioDigest(wav) == a.str("_sha256")
        else { throw Problem("excerpt_proof", "Use an intact retained Logic receipt only.") }
        func int(_ i: Int) -> Int {
            wav.withUnsafeBytes { Int($0.loadUnaligned(fromByteOffset: i, as: UInt32.self).littleEndian) }
        }
        let rate = int(24)
        let count = (wav.count - 44) / 4
        guard (8000...192000).contains(rate), int(40) == count * 4, wav.count == 44 + 4 * count else {
            throw Problem("excerpt_format", "Expected measured stereo PCM.")
        }
        let from = Int((start * Double(rate)).rounded()) - a.int("_firstFrame")
        let n = min(count - from, Int((seconds * Double(rate)).rounded()))
        guard from >= 0, n > 0 else { throw Problem("excerpt_window", "Choose a window within the retained audio.") }
        var pcm = StudioPCM.blank(n, rate: rate)
        wav.withUnsafeBytes { (data: UnsafeRawBufferPointer) in
            for i in 0..<n {
                let j = 44 + (i + from) * 4
                pcm.left[i] = Float(data.loadUnaligned(fromByteOffset: j, as: Int16.self).littleEndian) / 32768
                pcm.right[i] = Float(data.loadUnaligned(fromByteOffset: j + 2, as: Int16.self).littleEndian) / 32768
            }
        }
        return pcm
    }
}
