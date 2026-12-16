import AVFoundation
import Accelerate
import CryptoKit
import Foundation

func studioRound(_ x: Double, _ precision: Double = 100) -> Double { (x * precision).rounded() / precision }
func studioAmplitude(_ db: Double) -> Double { pow(10, db / 20) }
func studioDb(_ x: Double) -> Double { 20 * log10(max(1e-12, x)) }
func studioDigest(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

/// Mono is kept native for file analysis. Listening comparisons explicitly
/// use dual mono so both versions have the same playback channel layout.
struct StudioPCM {
    let rate: Int
    var left: [Float]
    var right: [Float]
    var count: Int { left.count }
    var channels: Int { right.isEmpty ? 1 : 2 }
    var duration: Double { Double(count) / Double(rate) }
    func stereo() -> StudioPCM {
        StudioPCM(rate: rate, left: left, right: right.isEmpty ? left : right)
    }
    func prefix(_ n: Int) -> StudioPCM {
        if n >= count { return self }
        return StudioPCM(rate: rate, left: Array(left.prefix(n)), right: Array(right.prefix(n)))
    }
    static func read(_ path: String, start: Double, seconds: Double, maxFrames: Int) throws -> StudioPCM {
        let url = try fileURL(path, suffixes: audioSuffixes)
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]
        let before = try url.resourceValues(forKeys: keys)
        guard before.isRegularFile == true, start.isFinite, (0...86400).contains(start), seconds.isFinite,
            seconds > 0, seconds <= 900
        else { throw Problem("audio_window", "Select a local audio file and a valid time range.") }
        let file = try AVAudioFile(forReading: url, commonFormat: .pcmFormatFloat32, interleaved: false)
        let format = file.processingFormat
        let channels = Int(format.channelCount)
        guard (1...2).contains(channels), (8000...192000).contains(format.sampleRate),
            format.sampleRate.rounded() == format.sampleRate
        else {
            throw Problem("studio_format", "Use mono or stereo at 8–192 kHz.")
        }
        let rate = Int(format.sampleRate)
        let first = Int((Double(rate) * start).rounded())
        let frames = min(Int(file.length) - first, Int((Double(rate) * seconds).rounded()))
        guard frames > 0, frames <= maxFrames else {
            throw Problem(
                "audio_budget", "Check the start or choose a shorter window at this sample rate.",
                ["maxFrames": maxFrames])
        }
        var pcm = StudioPCM(rate: rate, left: [], right: [])
        pcm.left.reserveCapacity(frames)
        if channels == 2 { pcm.right.reserveCapacity(frames) }
        guard let block = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 16384) else {
            throw Problem("buffer", "Cannot allocate PCM buffer.")
        }
        file.framePosition = AVAudioFramePosition(first)
        while pcm.count < frames {
            try file.read(into: block, frameCount: AVAudioFrameCount(min(16384, frames - pcm.count)))
            let n = Int(block.frameLength)
            guard n > 0, let data = block.floatChannelData else { break }
            for c in 0..<channels {
                let samples = UnsafeBufferPointer(start: data[c], count: n)
                guard samples.allSatisfy({ $0.isFinite && abs($0) <= 128 }) else {
                    throw Problem("invalid_audio", "Decoded audio has non-finite or out-of-range samples.")
                }
                if c == 0 { pcm.left.append(contentsOf: samples) } else { pcm.right.append(contentsOf: samples) }
            }
        }
        let after = try url.resourceValues(forKeys: keys)
        guard before.fileSize == after.fileSize, before.contentModificationDate == after.contentModificationDate,
            pcm.count > 0
        else { throw Problem("studio_changed", "File empty or changed while decoding.") }
        return pcm
    }
    /// Preview only. Apply one fixed, disclosed gain. Keep the original
    /// duration and measure the actual quantized samples, not just the input.
    func audition(gainDb: Double, frameLimit: Int = 1_152_000) throws -> (Data, StudioMeasurement) {
        guard count <= frameLimit, gainDb.isFinite, gainDb <= 18 else {
            throw Problem("audio_budget", "Shorten the audition excerpt.")
        }
        let gain = studioAmplitude(gainDb)
        var samples = [Int16]()
        samples.reserveCapacity(channels * count)
        var quantized = StudioPCM(rate: rate, left: [], right: [])
        quantized.left.reserveCapacity(count)
        if channels == 2 { quantized.right.reserveCapacity(count) }
        func convert(_ sample: Float) throws -> Int16 {
            let y = (Double(sample) * gain * 32768).rounded()
            guard y.isFinite, y >= -32768, y <= 32767 else {
                throw Problem("preview_overload", "Preview would clip.")
            }
            return Int16(y)
        }
        for i in 0..<count {
            let l = try convert(left[i])
            samples.append(l)
            quantized.left.append(Float(l) / 32768)
            if channels == 2 {
                let r = try convert(right[i])
                samples.append(r)
                quantized.right.append(Float(r) / 32768)
            }
        }
        return (wav(samples, channels: channels, rate: rate), try StudioMeasurement(quantized))
    }
}

// Same K weighting, block gates and Annex 2 interpolation as logic_audio.
// Process in blocks to keep working memory independent of song length.
struct StudioMeasurement {
    let peak: Double, truePeak: Double, rms: Double
    let lufs: Double?, correlation: Double?, sideRatio: Double?, quietDb: Double?, crestDb: Double?
    let fullScale: Int
    let bins: [Double]  // 100 ms K-weighted channel-summed power
    let envelope: [Double]
    init(_ audio: StudioPCM, envelopeBins: Int = 0, interpolate: Bool = true) throws {
        let rate = Double(audio.rate)
        let n = audio.count
        guard n > 0, audio.channels == 1 || audio.right.count == n else {
            throw Problem("audio_length", "Expected nonempty aligned audio.")
        }
        let hop = Int((rate / 10).rounded())
        var power = [Double](repeating: 0, count: n / hop + 1)
        var env = [Double](repeating: 0, count: max(0, min(envelopeBins, 2048)))
        var meters = (0..<audio.channels).map { _ in Meter(rate: rate) }
        for c in 0..<audio.channels {
            let samples = c == 0 ? audio.left : audio.right
            try samples.withUnsafeBufferPointer { data in
                for offset in stride(from: 0, to: n, by: 16384) {
                    let b = UnsafeBufferPointer(
                        start: data.baseAddress!.advanced(by: offset), count: min(16384, n - offset))
                    try meters[c].update(
                        b, offset: offset, rate: rate, hop: hop, power: &power, envelope: &env, total: n,
                        oversample: interpolate)
                }
            }
            if interpolate {
                let tail = [Float](repeating: 0, count: 11)
                tail.withUnsafeBufferPointer { meters[c].intersample($0) }
            }
        }
        peak = meters.map(\.peak).max() ?? 0
        truePeak = max(peak, Double(meters.map(\.truePeak).max() ?? 0))
        fullScale = meters.reduce(0) { $0 + $1.clipped }
        let sum = meters.reduce(0) { $0 + $1.square }
        rms = sqrt(sum / Double(n * audio.channels))
        crestDb = rms > 0 ? studioRound(studioDb(peak / rms)) : nil
        if audio.channels == 2 && sum > 0 {
            var dot = 0.0
            for i in 0..<n { dot += Double(audio.left[i]) * Double(audio.right[i]) }
            let norm = sqrt(meters[0].square * meters[1].square)
            correlation = norm > 0 ? studioRound(min(1, max(-1, dot / norm)), 10000) : nil
            sideRatio = studioRound(max(0, min(1, (sum - 2 * dot) / (2 * sum))), 10000)
        } else {
            correlation = nil
            sideRatio = nil
        }
        lufs = loudness(power, hop: hop, total: n)
        bins = power.prefix(n / hop).map { $0 / Double(hop) }
        let sorted = bins.sorted()
        let low = sorted.isEmpty ? 0 : sorted[Int(Double(sorted.count - 1) * 0.1)]
        quietDb = low > 1e-16 ? studioRound(-0.691 + 10 * log10(low)) : nil
        envelope = env.map { studioRound($0, 10000) }
    }
    var item: Obj {
        compact([
            "integratedLUFS": lufs, "samplePeakDbFS": roundedDB(peak), "estimatedTruePeakDbTP": roundedDB(truePeak),
            "rmsDbFS": roundedDB(rms), "crestDb": crestDb, "stereoCorrelation": correlation,
            "sideEnergyRatio": sideRatio,
            "quietDecileLKFS": quietDb, "samplesAtOrAboveFullScale": fullScale, "silent": peak == 0,
        ])
    }
}
