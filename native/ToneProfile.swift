import Foundation

/// Single-note estimates. Stronger-channel analysis avoids cancelling an
/// antiphase stereo pair. Keep calibration and music judgments separate.
struct ToneProfile {
    struct Pitch {
        let hz: Double, periodicity: Double
        var note: Double { 69 + 12 * log2(hz / 440) }
        var midi: Int { Int(note.rounded()) }
    }
    let pitch: Pitch?
    let attack: Double, hold: Double, tail: Double, offset: Double
    let shape: [Double], partials: [Double]
    let profile: BandFrame
    let levels: StudioMeasurement
    let duration: Double
    let stable: Bool
    var role: String {
        if let p = pitch, p.hz < 145 { return "bass" }
        if attack > 0.12 { return "pad" }
        if hold < duration * 0.32 { return "pluck" }
        if (profile.centroid ?? 0) > 1100 { return "lead" }
        return "keys"
    }
    var info: Obj {
        compact([
            "seconds": duration, "pitchHz": pitch.map { studioRound($0.hz) }, "midi": pitch?.midi,
            "cents": pitch.map { studioRound(($0.note - Double($0.midi)) * 100, 10) },
            "periodicity": pitch.map { studioRound($0.periodicity, 1000) }, "stablePitch": stable,
            "onsetMs": studioRound(1000 * offset), "riseMs": studioRound(1000 * attack),
            "bodyMs": studioRound(1000 * hold), "tailMs": studioRound(1000 * tail),
            "partialAmplitudes": partials.map { studioRound($0, 10000) }, "levels": levels.item,
            "spectrum": profile.summary,
            "roleHint": pitch == nil ? nil : role,
        ])
    }
    init(_ pcm: StudioPCM) throws {
        guard (0.39999...6.001).contains(pcm.duration) else {
            throw Problem("match_duration", "Choose 0.4–6 s of an isolated note.")
        }
        duration = pcm.duration
        levels = try StudioMeasurement(pcm)
        profile = try StudioSpectrum.analyze(pcm, step: 0.15, harmonic: false, hopSeconds: 0.02).full
        guard levels.peak > 0.0001, profile.total > 1e-12 else {
            throw Problem("match_silent", "No useful pitched audio in this excerpt.")
        }
        let rate = pcm.rate
        let x =
            pcm.left.reduce(0.0) { $0 + Double($1 * $1) } >= pcm.right.reduce(0.0) { $0 + Double($1 * $1) }
            ? pcm.left : pcm.right
        let step = max(1, rate / 100)
        var env = [Double]()
        for start in stride(from: 0, to: pcm.count, by: step) {
            let end = min(start + step, pcm.count)
            var sum = 0.0
            for j in start..<end { sum += Double(x[j]) * Double(x[j]) }
            env.append(sqrt(sum / Double(end - start)))
        }
        let peak = max(1e-9, env.max() ?? 0)
        env = env.map { $0 / peak }
        let first = env.firstIndex { $0 > 0.035 } ?? 0
        let full = env.firstIndex { $0 > 0.85 } ?? first
        let body = env.lastIndex { $0 > 0.40 } ?? full
        let end = env.lastIndex { $0 > 0.05 } ?? body
        let seconds = Double(step) / Double(rate)
        offset = Double(first) * seconds
        attack = Double(max(0, full - first)) * seconds
        hold = Double(max(1, body - first + 1)) * seconds
        tail = Double(max(0, end - body)) * seconds
        var outline = [Double]()
        for b in 0..<24 {
            let a = env.count * b / 24
            let k = env.count * (b + 1) / 24
            outline.append(env[a..<k].reduce(0, +) / Double(k - a))
        }
        shape = outline
        let length = min(rate / 7, x.count)
        var candidates = [Pitch]()
        for i in 0..<6 {
            let center = (full + (body - full) * i / 5) * step
            let start = max(0, min(x.count - length, center - length / 3))
            if let p = Self.detect(x, from: start, count: length, rate: rate) { candidates.append(p) }
        }
        candidates.sort { $0.hz < $1.hz }
        let mid = candidates.isEmpty ? nil : candidates[candidates.count / 2]
        pitch = mid
        if let mid {
            let close = candidates.filter { abs($0.note - mid.note) < 0.55 }
            stable = close.count >= 4 && mid.periodicity > 0.83 && mid.midi >= 24 && mid.midi <= 96
            let start = max(0, min(x.count - length, full * step - length / 6))
            partials = Self.harmonics(x, from: start, count: length, rate: rate, f: mid.hz)
        } else {
            stable = false
            partials = []
        }
    }
    // Cumulative-mean normalized difference (YIN) on a smoothed, reduced-rate window.
    static func detect(_ x: [Float], from: Int, count: Int, rate: Int) -> Pitch? {
        let stride = max(1, rate / 12000)
        let sr = Double(rate) / Double(stride)
        let n = count / stride
        guard n > 512 else { return nil }
        var buffer = [Double](repeating: 0, count: n)
        for i in 0..<n {
            for j in 0..<stride { buffer[i] += Double(x[from + i * stride + j]) / Double(stride) }
        }
        let maxTau = min(n / 3, Int(sr / 32))
        let start = max(2, Int(sr / 1140))
        var v = [Double](repeating: 1, count: maxTau + 1)
        var running = 0.0
        for lag in 1...maxTau {
            var sum = 0.0
            for j in 0..<(n - maxTau) {
                let d = buffer[j] - buffer[j + lag]
                sum += d * d
            }
            running += sum
            if running > 1e-10 { v[lag] = sum * Double(lag) / running }
        }
        guard var i = (start..<maxTau).first(where: { v[$0] < 0.18 }) else { return nil }
        while i < maxTau && v[i + 1] < v[i] { i += 1 }
        guard i < maxTau else { return nil }
        let curvature = v[i - 1] + v[i + 1] - 2 * v[i]
        let shift = curvature > 1e-12 ? (v[i - 1] - v[i + 1]) / (2 * curvature) : 0
        let hz = sr / (Double(i) + min(0.5, max(-0.5, shift)))
        return Pitch(hz: hz, periodicity: max(0, min(1, 1 - v[i])))
    }
    static func harmonics(_ x: [Float], from: Int, count: Int, rate: Int, f: Double) -> [Double] {
        let n = min(24, Int(Double(rate) * 0.46 / f))
        guard n > 0 else { return [] }
        var bins = [Double]()
        let taper = (0..<count).map { 0.5 - 0.5 * cos(2 * Double.pi * Double($0) / Double(count)) }
        for h in 1...n {
            var a = 0.0
            var b = 0.0
            let phase = 2 * Double.pi * Double(h) * f / Double(rate)
            for j in 0..<count {
                let z = Double(x[from + j]) * taper[j]
                a += z * cos(phase * Double(j))
                b += z * sin(phase * Double(j))
            }
            bins.append(hypot(a, b))
        }
        let top = max(1e-8, bins.max() ?? 0)
        return bins.map { studioRound(min(1, $0 / top), 10000) }
    }
    func distance(_ other: ToneProfile) -> Double {
        func mae(_ x: [Double], _ y: [Double]) -> Double {
            let diff = zip(x, y).reduce(0.0) { $0 + abs($1.0 - $1.1) }
            return diff / Double(max(1, min(x.count, y.count)))
        }
        let spectral = zip(profile.shares, other.profile.shares).reduce(0.0) { $0 + pow(sqrt($1.0) - sqrt($1.1), 2) }
        let envelope = mae(shape, other.shape)
        let tilt = min(1, abs(log2(((profile.centroid ?? 0) + 40) / ((other.profile.centroid ?? 0) + 40))) / 3)
        let stereo = abs((levels.sideRatio ?? 0) - (other.levels.sideRatio ?? 0))
        let partial = min(1, mae(Array(partials.prefix(12)), Array(other.partials.prefix(12))) * 3)
        let mismatch: Double
        if let x = pitch, let y = other.pitch { mismatch = min(1, abs(x.note - y.note) / 1.5) } else { mismatch = 1 }
        return 0.25 * sqrt(spectral / 2) + 0.25 * envelope + 0.13 * tilt + 0.09 * stereo + 0.13 * partial + 0.15
            * mismatch
    }
}
