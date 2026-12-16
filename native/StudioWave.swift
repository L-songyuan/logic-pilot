import CryptoKit
import Darwin
import Foundation

/// Exclusive PCM24 writer. Identical requests generate identical files,
/// including optional deterministic 1 LSB triangular dither.
enum StudioWave {
    struct Dither {
        var seed: UInt64 = 0xe5be_a805_d3d0_3639
        @inline(__always) mutating func noise() -> Double {
            seed ^= seed << 13
            seed ^= seed >> 7
            seed ^= seed << 17
            return Double(seed >> 32) / 4_294_967_296
        }
    }

    static func write(_ pcm: StudioPCM, path: String, trimDb: Double = 0, dither: Bool = false) throws -> Obj {
        let dest = try outputURL(path)
        guard dest.pathExtension == "wav", pcm.channels == 2, pcm.left.count == pcm.right.count,
            !dest.pathComponents.contains(where: {
                ["app", "component", "framework", "plugin", "bundle", "logicx", "band", "vst3"].contains(
                    ($0 as NSString).pathExtension.lowercased())
            }),
            (1...24_000_000).contains(pcm.count), (-12...0).contains(trimDb)
        else {
            throw Problem("mix_output", "Choose a new stereo WAV in a regular local folder.")
        }
        let bytes = UInt32(pcm.count * 6)
        var header = Data()
        func label(_ s: String) { header.append(contentsOf: s.utf8) }
        func word<T: FixedWidthInteger>(_ n: T) {
            var raw = n.littleEndian
            withUnsafeBytes(of: &raw) { header.append(contentsOf: $0) }
        }
        label("RIFF")
        word(bytes + 36)
        label("WAVEfmt ")
        word(UInt32(16))
        word(UInt16(1))
        word(UInt16(2))
        word(UInt32(pcm.rate))
        word(UInt32(pcm.rate * 6))
        word(UInt16(6))
        word(UInt16(24))
        label("data")
        word(bytes)
        let fd = Darwin.open(dest.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw Problem("mix_output", "Output unavailable or already exists.") }
        Dispatch.mark("new PCM24")
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? file.close() }
        var hash = SHA256()
        try file.write(contentsOf: header)
        hash.update(data: header)
        let scale = studioAmplitude(trimDb) * 8_388_608
        var rng = Dither()
        for start in stride(from: 0, to: pcm.count, by: 16384) {
            let end = min(start + 16384, pcm.count)
            var chunk = Data(count: (end - start) * 6)
            try chunk.withUnsafeMutableBytes { (ptr: UnsafeMutableRawBufferPointer) in
                var offset = 0
                for i in start..<end {
                    for c in 0...1 {
                        let value = Double(c == 0 ? pcm.left[i] : pcm.right[i])
                        let tpdf = dither && value != 0 ? rng.noise() - rng.noise() : 0
                        let level = (value * scale + tpdf).rounded()
                        guard level.isFinite, level >= (-8_388_608), level <= 8_388_607 else {
                            throw Problem("mix_clip", "The output exceeds PCM24 limits. Reduce the level.")
                        }
                        let sample = Int32(level)
                        ptr[offset] = UInt8(truncatingIfNeeded: sample)
                        ptr[offset + 1] = UInt8(truncatingIfNeeded: sample >> 8)
                        ptr[offset + 2] = UInt8(truncatingIfNeeded: sample >> 16)
                        offset += 3
                    }
                }
            }
            try file.write(contentsOf: chunk)
            hash.update(data: chunk)
        }
        try file.synchronize()
        let signature = hash.finalize().map { String(format: "%02x", $0) }.joined()
        return [
            "path": dest.path, "size": Int(bytes) + 44, "sha256": signature, "gainDb": -trimDb,
            "frames": pcm.count, "sampleRate": pcm.rate, "channels": 2, "bitDepth": 24, "dither": dither,
        ]
    }
}
