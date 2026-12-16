import AVFoundation
import Accelerate
import Foundation

let audioSuffixes = ["wav", "wave", "bwf", "aif", "aiff", "aifc", "caf", "m4a", "flac", "mp3", "aac", "mp4", "alac"]
func roundedDB(_ linear: Double) -> Double? {
    guard linear.isFinite, linear > 0 else { return nil }
    return (2000 * log10(linear)).rounded() / 100
}
private struct Biquad {
    var b0: Double, b1: Double, b2: Double, a1: Double, a2: Double
    var z1 = 0.0, z2 = 0.0
    @inline(__always) mutating func run(_ x: Double) -> Double {
        let y = b0 * x + z1
        z1 = b1 * x - a1 * y + z2
        z2 = b2 * x - a2 * y
        return y
    }
    init(_ rate: Double, shelf: Bool) {
        let frequency = shelf ? 1681.974450955533 : 38.13547087602444
        let q = shelf ? 0.7071752369554196 : 0.5003270373238773
        let k = tan(Double.pi * frequency / rate)
        let d = 1 + k / q + k * k
        a1 = 2 * (k * k - 1) / d
        a2 = (1 - k / q + k * k) / d
        if shelf {
            let gain = pow(10.0, 3.999843853973347 / 20)
            let middle = pow(gain, 0.4996667741545416)
            b0 = (gain + middle * k / q + k * k) / d
            b1 = 2 * (k * k - gain) / d
            b2 = (gain - middle * k / q + k * k) / d
        } else {
            b0 = 1
            b1 = -2
            b2 = 1
        }
    }
}

// Four phase interpolation from ITU-R BS.1770 Annex 2. Coefficients are exact binary fractions.
private let peakFilters: [[Float]] = {
    let a: [Float] = [14, 90, -161, 272, -487, 1125, 7964, -838, 390, -218, 122, -68]
    let b: [Float] = [-239, 240, -424, 730, -1364, 3810, 6388, -1641, 832, -477, 271, -155]
    return [a, b, Array(b.reversed()), Array(a.reversed())].map { $0.map { $0 / 8192 } }
}()
private struct Meter {
    var shelf: Biquad, rolloff: Biquad
    var peak = 0.0, square = 0.0, sum = 0.0
    var clipped = 0, truePeak = Float.zero
    var history = [Float](repeating: 0, count: 11)
    init(rate: Double) {
        shelf = Biquad(rate, shelf: true)
        rolloff = Biquad(rate, shelf: false)
    }
    mutating func intersample(_ samples: UnsafeBufferPointer<Float>) {
        var input = history
        input.append(contentsOf: samples)
        let n = samples.count
        var filtered = [Float](repeating: 0, count: n)
        for taps in peakFilters {
            vDSP_conv(input, 1, taps, 1, &filtered, 1, vDSP_Length(n), 12)
            var p: Float = 0
            vDSP_maxmgv(filtered, 1, &p, vDSP_Length(n))
            truePeak = max(truePeak, p)
        }
        history = Array(input.suffix(11))
    }
    mutating func update(
        _ samples: UnsafeBufferPointer<Float>, offset: Int, rate: Double, hop: Int, power: inout [Double],
        envelope: inout [Double], total: Int, oversample: Bool
    ) throws {
        for i in samples.indices {
            let x = Double(samples[i])
            guard x.isFinite else { throw Problem("invalid_audio", "A decoded sample is not finite.") }
            peak = max(peak, abs(x))
            sum += x
            square += x * x
            if abs(x) >= 1 { clipped += 1 }
            let k = rolloff.run(shelf.run(x))
            power[(offset + i) / hop] += k * k
            if !envelope.isEmpty {
                let b = (offset + i) * envelope.count / total
                envelope[b] = max(envelope[b], abs(x))
            }
        }
        if oversample { intersample(samples) }
    }
}
private func loudness(_ bins: [Double], hop: Int, total: Int) -> Double? {
    let count = min(bins.count, total / hop)
    guard count >= 4 else { return nil }
    var powers = [Double]()
    let absolute = pow(10, (-70.0 + 0.691) / 10)
    for j in 0...(count - 4) {
        let mean = (bins[j] + bins[j + 1] + bins[j + 2] + bins[j + 3]) / Double(4 * hop)
        if mean > absolute { powers.append(mean) }
    }
    guard !powers.isEmpty else { return nil }
    let relative = powers.reduce(0, +) / Double(powers.count) / 10
    let final = powers.filter { $0 > relative }
    guard !final.isEmpty else { return nil }
    return ((-0.691 + 10 * log10(final.reduce(0, +) / Double(final.count))) * 100).rounded() / 100
}
private func wav(_ pcm: [Int16], channels: Int, rate: Int) -> Data {
    var bytes = Data()
    func ascii(_ text: String) { bytes.append(contentsOf: text.utf8) }
    func le<T: FixedWidthInteger>(_ v: T) {
        var raw = v.littleEndian
        withUnsafeBytes(of: &raw) { bytes.append(contentsOf: $0) }
    }
    let len = UInt32(pcm.count * 2)
    ascii("RIFF")
    le(len + 36)
    ascii("WAVEfmt ")
    le(UInt32(16))
    le(UInt16(1))
    le(UInt16(channels))
    le(UInt32(rate))
    le(UInt32(rate * channels * 2))
    le(UInt16(channels * 2))
    le(UInt16(16))
    ascii("data")
    le(len)
    pcm.withUnsafeBytes { bytes.append(contentsOf: $0) }
    return bytes
}

func analyzeAudio(_ args: Obj) throws -> Obj {
    let url = try fileURL(args.require("path"), suffixes: audioSuffixes)
    let props = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey])
    guard props.isRegularFile == true else { throw Problem("not_file", "Select an audio file.") }
    let file = try AVAudioFile(forReading: url, commonFormat: .pcmFormatFloat32, interleaved: false)
    let format = file.processingFormat
    let channels = Int(format.channelCount)
    let rate = format.sampleRate
    guard (1...32).contains(channels), (8000...384000).contains(rate), file.length > 0 else {
        throw Problem("empty_audio", "Unsupported channel count, rate or empty file.")
    }
    let action = try args.require("action")
    let preview = action == "preview"
    let start = Int(((args.number("start") ?? 0) * rate).rounded())
    let frames = Int(file.length)
    guard start >= 0, start < frames else { throw Problem("outside_file", "Start lies outside the file.") }
    var n = frames - start
    if let duration = args.number("seconds") { n = min(n, Int((duration * rate).rounded())) }
    if preview {
        guard channels <= 2 else {
            throw Problem("preview_format", "Preview supports mono or stereo. Analyze multichannel audio instead.")
        }
        let maxFrames = min(Int(rate * 12), 2_000_000 / channels)
        n = min(n, maxFrames)
    }
    let info: Obj = compact([
        "path": url.path, "fileBytes": props.fileSize, "sampleRate": rate, "channels": channels,
        "duration": Double(frames) / rate, "frames": frames,
        "formatID": file.fileFormat.streamDescription.pointee.mFormatID,
    ])
    if action == "info" { return observed(info) }
    guard n > 0, n * channels <= 320_000_000 else {
        throw Problem("audio_budget", "Choose a shorter window (up to 320 million channel samples).")
    }
    let hop = Int((rate / 10).rounded())
    let oversample = (args["truePeak"] as? Bool ?? true) && channels <= 8
    var meters = (0..<channels).map { _ in Meter(rate: rate) }
    var power = [Double](repeating: 0, count: n / hop + 1)
    var envelope = [Double](repeating: 0, count: max(0, min(500, args.int("bins", 0))))
    let capacity: AVAudioFrameCount = 16384
    guard let block = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else {
        throw Problem("buffer", "Failed to allocate audio buffer.")
    }
    var position = 0
    var cross = 0.0
    var pcm = [Int16]()
    if preview { pcm.reserveCapacity(n * channels) }
    file.framePosition = AVAudioFramePosition(start)
    while position < n {
        try file.read(into: block, frameCount: AVAudioFrameCount(min(n - position, Int(capacity))))
        let count = Int(block.frameLength)
        guard count > 0, let data = block.floatChannelData else { break }
        for ch in 0..<channels {
            try meters[ch].update(
                UnsafeBufferPointer(start: data[ch], count: count), offset: position, rate: rate, hop: hop,
                power: &power, envelope: &envelope, total: n, oversample: oversample)
        }
        if channels == 2 {
            for j in 0..<count { cross += Double(data[0][j]) * Double(data[1][j]) }
        }
        if preview {
            for j in 0..<count {
                for ch in 0..<channels {
                    pcm.append(Int16(max(-32768, min(32767, Int((max(-1, min(1, data[ch][j])) * 32768).rounded())))))
                }
            }
        }
        position += count
    }
    guard position > 0 else { throw Problem("zero_frames", "No audio decoded.") }
    let current = try url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey])
    guard current.fileSize == props.fileSize, current.contentModificationDate == props.contentModificationDate else {
        throw Problem("render_in_progress", "File changed during measurement. Wait for render completion.")
    }
    if oversample {
        let tail = [Float](repeating: 0, count: 11)
        tail.withUnsafeBufferPointer { padding in for ch in 0..<channels { meters[ch].intersample(padding) } }
    }
    var out = info
    out["start"] = Double(start) / rate
    out["seconds"] = Double(position) / rate
    out["completeWindow"] = position == n
    out["silent"] = meters.allSatisfy { $0.peak == 0 }
    let peak = meters.map(\.peak).max() ?? 0
    out["samplePeakDbFS"] = roundedDB(peak)
    if oversample { out["estimatedTruePeakDbTP"] = roundedDB(max(peak, Double(meters.map(\.truePeak).max() ?? 0))) }
    if channels <= 2 { out["integratedLUFS"] = loudness(power, hop: hop, total: position) }
    out["rmsDbFS"] = roundedDB(sqrt(meters.reduce(0) { $0 + $1.square } / Double(position * channels)))
    out["samplesAtOrAboveFullScale"] = meters.reduce(0) { $0 + $1.clipped }
    out["perChannel"] = meters.map { meter in
        compact([
            "samplePeakDbFS": roundedDB(meter.peak), "rmsDbFS": roundedDB(sqrt(meter.square / Double(position))),
            "dc": meter.sum / Double(position), "fullScaleSamples": meter.clipped,
        ])
    }
    if channels == 2 && meters[0].square * meters[1].square > 0 {
        out["stereoCorrelation"] = max(-1, min(1, cross / sqrt(meters[0].square * meters[1].square)))
    }
    if !envelope.isEmpty { out["peakEnvelope"] = envelope.map { ($0 * 10000).rounded() / 10000 } }
    if preview { out["_audio"] = wav(pcm, channels: channels, rate: Int(rate.rounded())).base64EncodedString() }
    out["scope"] =
        "Decoded file window. Integrated loudness uses K weighting and 400 ms gated blocks (mono/stereo only). No LUFS for silence or <400 ms. True peak is a 4x estimate. Preview is PCM16."
    return observed(out)
}
