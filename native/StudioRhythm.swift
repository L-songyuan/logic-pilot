import Foundation

enum StudioRhythm {
    /// 5 ms novelty envelope. Compare both low and broadband energy to
    /// recent history, retaining isolated attacks rather than sustained pitch.
    static func inspect(_ pcm: StudioPCM) -> Obj {
        let hop = max(1, Int((Double(pcm.rate) / 200).rounded()))
        let fps = Double(pcm.rate) / Double(hop)
        let n = pcm.count / hop
        var novel = [Double](repeating: 0, count: n)
        let none: Obj = ["reliable": false, "onsets": 0, "candidates": [Obj]()]
        guard n >= 10 else { return none }
        var l = 0.0
        var r = 0.0
        var oldL = 0.0
        var oldR = 0.0
        let low = 1 - exp(-2 * Double.pi * 175 / Double(pcm.rate))
        var bass = 0.0
        var wide = 0.0
        var edge = 0.0
        let mono = pcm.channels == 1
        for j in 0..<n {
            var a = 0.0
            var b = 0.0
            var c = 0.0
            for i in j * hop..<(j + 1) * hop {
                let x = Double(pcm.left[i])
                let y = mono ? x : Double(pcm.right[i])
                l += low * (x - l)
                r += low * (y - r)
                a += l * l + r * r
                b += x * x + y * y
                c += (x - oldL) * (x - oldL) + (y - oldR) * (y - oldR)
                oldL = x
                oldR = y
            }
            let scale = 0.5 / Double(hop)
            a = sqrt(a * scale)
            b = sqrt(b * scale)
            c = sqrt(c * scale)
            let attack = max(0, a - bass * 1.22) * 0.55 + max(0, b - wide * 1.18) + max(0, c - edge * 1.2) * 1.5
            if attack > 0.00004 { novel[j] = sqrt(attack) }
            bass += 0.2 * (a - bass)
            wide += 0.2 * (b - wide)
            edge += 0.2 * (c - edge)
        }
        let maxPeak = novel.max() ?? 0
        guard maxPeak > 0 else { return none }
        var peaks = [Int]()
        let threshold = maxPeak * 0.115
        for j in 0..<n where novel[j] > threshold {
            if j > 0 && novel[j] < novel[j - 1] || j + 1 < n && novel[j] <= novel[j + 1] { continue }
            if let k = peaks.last, j - k < 11 {
                if novel[j] > novel[k] { peaks[peaks.count - 1] = j }
            } else {
                peaks.append(j)
            }
        }
        var out = none
        out["onsets"] = peaks.count
        out["onsetsPerSecond"] = studioRound(Double(peaks.count) / pcm.duration)
        out["strongestAttacks"] = peaks.sorted { novel[$0] > novel[$1] }.prefix(12).sorted().map {
            studioRound(Double($0) / fps, 1000)
        }
        guard pcm.duration >= 2.5, peaks.count >= 4 else { return out }
        var pulse = [Double](repeating: 0, count: n)
        for k in peaks {
            for d in -5...5 where k + d >= 0 && k + d < n {
                pulse[k + d] += novel[k] * exp(-Double(d * d) / 9)
            }
        }
        let lower = Int(60 * fps / 200)
        let upper = Int(ceil(60 * fps / 52))
        var correlation = [Double](repeating: 0, count: upper * 2 + 2)
        for lag in (lower / 2)..<min(n - 1, correlation.count) {
            var x = 0.0
            var y = 0.0
            var xy = 0.0
            for i in lag..<n {
                let a = pulse[i]
                let b = pulse[i - lag]
                x += a * a
                y += b * b
                xy += a * b
            }
            if x * y > 1e-12 { correlation[lag] = xy / sqrt(x * y) }
        }
        var ranked = [(bpm: Double, score: Double, raw: Double, phase: Double)]()
        for lag in lower...upper {
            let v = correlation[lag]
            let a = correlation[lag - 1]
            let b = correlation[lag + 1]
            guard v >= a, v > b, v > 0.08 else { continue }
            let period = Double(lag) + max(-0.5, min(0.5, 0.5 * (a - b) / (a + b - 2 * v)))
            let bpm = 60 * fps / period
            if !(51.9...200.1).contains(bpm) { continue }
            var sinSum = 0.0
            var cosSum = 0.0
            for t in peaks {
                let angle = 2 * Double.pi * Double(t) / period
                sinSum += sin(angle) * novel[t]
                cosSum += cos(angle) * novel[t]
            }
            let angle = atan2(sinSum, cosSum) / (2 * Double.pi)
            let phase = angle < -0.025 ? angle + 1 : max(0, angle)
            let tempoWeight = 0.9 + 0.1 * exp(-pow(log2(bpm / 112), 2))
            let score = max(0, (0.82 * v + 0.18 * correlation[2 * lag] - 0.14 * correlation[lag / 2]) * tempoWeight)
            ranked.append((bpm, score, v, phase * period / fps))
        }
        ranked.sort { $0.score > $1.score }
        out["candidates"] = ranked.prefix(4).map {
            [
                "bpm": studioRound($0.bpm, 10), "periodicity": studioRound($0.raw, 1000),
                "rankScore": studioRound($0.score, 1000),
            ]
        }
        guard let best = ranked.first, best.score >= 0.29, best.raw >= 0.32 else { return out }
        out["bpm"] = studioRound(best.bpm, 10)
        out["pulseOffsetSeconds"] = studioRound(best.phase, 1000)
        let margin = best.score - (ranked.dropFirst().first?.score ?? 0)
        out["reliable"] = best.raw > 0.5 && margin > 0.075 && peaks.count >= 6
        out["ambiguous"] = margin <= 0.075
        return out
    }
}
