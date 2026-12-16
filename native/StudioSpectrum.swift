import Accelerate
import Foundation

struct BandFrame {
    var energy = [Double](repeating: 0, count: 8)
    var chroma = [Double](repeating: 0, count: 12)
    var total = 0.0, moment = 0.0, bassMid = 0.0, bassSide = 0.0
    var count = 0
    var level: Double { total / Double(max(count, 1)) }
    var centroid: Double? { total > 1e-16 ? studioRound(moment / total, 10) : nil }
    var shares: [Double] { energy.map { total > 1e-16 ? $0 / total : 0 } }
    mutating func add(_ other: BandFrame) {
        count += other.count
        total += other.total
        moment += other.moment
        bassMid += other.bassMid
        bassSide += other.bassSide
        for (i, n) in other.energy.enumerated() { energy[i] += n }
        for (i, n) in other.chroma.enumerated() { chroma[i] += n }
    }
    var summary: Obj {
        let bass = bassMid + bassSide
        return compact([
            "powerCentroidHz": centroid,
            "lowSideEnergyRatio": bass > max(1e-16, total * 0.0001) ? studioRound(bassSide / bass, 10000) : nil,
            "bands": shares.enumerated().map { i, x in
                compact([
                    "name": StudioSpectrum.names[i], "loHz": StudioSpectrum.edges[i],
                    "hiHz": StudioSpectrum.edges[i + 1],
                    "percent": studioRound(100 * x, 1000), "relativeDb": x > 1e-12 ? studioRound(10 * log10(x)) : nil,
                ])
            },
        ])
    }
}

/// One complex FFT of L+iR per Hann window. Pair conjugate bins to sum real
/// channel powers. A phase-inverted stereo signal must not disappear on analysis.
struct StudioSpectrum {
    static let edges = [20, 60, 160, 400, 1000, 2500, 6000, 12000, 20000]
    static let names = ["sub", "bass", "lowMid", "mid", "upperMid", "presence", "high", "air"]
    struct Scan {
        var full = BandFrame()
        var voices = StudioVoices()
        var hopSeconds = 0.045
        let step: Double
        var intervals: [BandFrame]
    }
    static func analyze(_ pcm: StudioPCM, step: Double, harmonic: Bool, hopSeconds: Double = 0.045) throws -> Scan {
        let rate = Double(pcm.rate)
        let log2n = max(10, min(16, Int(log2(rate / (harmonic ? 4.4 : 11)).rounded())))
        let n = 1 << log2n
        let used = min(n, pcm.count)
        let hop = max(32, Int((hopSeconds * rate).rounded()))
        let unit = rate / Double(n)
        guard used >= 32, step >= 0.05,
            let setup = vDSP_create_fftsetupD(vDSP_Length(log2n), FFTRadix(kFFTRadix2))
        else {
            throw Problem("spectrum_length", "The chosen window is too short for spectral analysis.")
        }
        defer { vDSP_destroy_fftsetupD(setup) }
        let window = (0..<used).map { 0.5 - 0.5 * cos(2 * Double.pi * Double($0) / Double(used - 1)) }
        let norm = 1 / (Double(n) * window.reduce(0) { $0 + $1 * $1 })
        let end = min(n / 2, Int(ceil(20000 / unit)))
        var band = [Int](repeating: -1, count: end)
        for k in 1..<end {
            let hz = unit * Double(k)
            for j in names.indices where hz >= Double(edges[j]) && hz < Double(edges[j + 1]) {
                band[k] = j
                break
            }
        }
        var scan = Scan(
            step: step, intervals: Array(repeating: BandFrame(), count: max(1, Int(ceil(pcm.duration / step)))))
        scan.hopSeconds = Double(hop) / rate
        var real = [Double](repeating: 0, count: n)
        var imag = real
        var power = [Double](repeating: 0, count: end + 1)
        let mono = pcm.channels == 1
        let pad = used / 2
        for center in stride(from: min(hop / 2, pcm.count / 2), to: pcm.count, by: hop) {
            let pos = center - pad
            for j in 0..<n {
                let index = j + pos
                if index < 0 || index >= pcm.count || j >= used {
                    real[j] = 0
                    imag[j] = 0
                    continue
                }
                let l = Double(pcm.left[index]) * window[j]
                real[j] = l
                imag[j] = mono ? l : Double(pcm.right[index]) * window[j]
            }
            real.withUnsafeMutableBufferPointer { r in
                imag.withUnsafeMutableBufferPointer { i in
                    var z = DSPDoubleSplitComplex(realp: r.baseAddress!, imagp: i.baseAddress!)
                    vDSP_fft_zipD(setup, &z, 1, vDSP_Length(log2n), FFTDirection(FFT_FORWARD))
                }
            }
            var frame = BandFrame()
            frame.count = 1
            for k in 1..<end {
                let a = real[k]
                let b = imag[k]
                let c = real[n - k]
                let d = imag[n - k]
                let value = ((a * a + b * b) + (c * c + d * d)) * norm * 0.5
                power[k] = value
                let idx = band[k]
                if idx < 0 { continue }
                frame.energy[idx] += value
                frame.total += value
                frame.moment += value * unit * Double(k)
                if idx < 2 {
                    let lr = (a + c) * (b + d) + (b - d) * (c - a)
                    let cross = lr * norm * 0.5
                    frame.bassMid += max(0, value * 0.5 + cross * 0.5)
                    frame.bassSide += max(0, value * 0.5 - cross * 0.5)
                }
            }
            if harmonic { scan.voices.analyze(power, step: unit, sum: frame.total, time: Double(center) / rate) }
            if harmonic && frame.total > 1e-12 {
                frame.chroma = pitches(power, unit: unit, energy: frame.total)
            }
            let index = min(scan.intervals.count - 1, Int(Double(center) / rate / step))
            scan.intervals[index].add(frame)
            scan.full.add(frame)
        }
        return scan
    }
    static func pitches(_ p: [Double], unit: Double, energy: Double) -> [Double] {
        var values = [Double](repeating: 0, count: 12)
        struct Peak { let hz: Double, power: Double }
        var peaks = [Peak]()
        let limit = min(Int(1650 / unit), p.count - 2)
        guard limit > 2 else { return values }
        for k in 2...limit where p[k] > p[k - 1] && p[k] >= p[k + 1] && p[k] > energy * 0.00015 {
            let a = log(max(p[k - 1], 1e-20))
            let b = log(p[k])
            let c = log(max(p[k + 1], 1e-20))
            let delta = max(-0.5, min(0.5, (a - c) / (2 * (a + c - 2 * b))))
            let hz = unit * (Double(k) + delta)
            if hz >= 48 { peaks.append(Peak(hz: hz, power: p[k])) }
        }
        let top = peaks.sorted { $0.power > $1.power }.prefix(24)
        // Reduce stable overtones rather than counting each as another note.
        for q in top {
            let midi = 69 + 12 * log2(q.hz / 440)
            let cls = Int(midi.rounded()) % 12
            let detune = abs(midi - midi.rounded())
            if cls < 0 || detune > 0.48 { continue }
            var factor = 1.0
            for lower in top where lower.hz < q.hz && lower.power > q.power * 0.6 {
                let ratio = q.hz / lower.hz
                let nearest = ratio.rounded()
                if nearest >= 2 && nearest <= 8 && abs(12 * log2(ratio / nearest)) < 0.24 {
                    factor = nearest == 2 || nearest == 4 || nearest == 8 ? 0.65 : 0.24
                    break
                }
            }
            values[cls] += pow(q.power, 0.37) * factor * exp(-3.8 * detune * detune)
        }
        return values
    }
}
