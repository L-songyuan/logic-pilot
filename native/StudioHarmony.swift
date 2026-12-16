import Foundation

enum StudioHarmony {
    static let pitch = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]
    // Krumhansl–Kessler profiles. Compare all 24 rotations to the
    // measured chroma distribution. Correlations are not probabilities.
    static let weights = [
        [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88],
        [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17],
    ]
    static func key(_ x: [Double]) -> Obj {
        let floor = x.max() ?? 0
        let count = x.filter { $0 > floor * 0.16 }.count
        let none: Obj = ["reliable": false, "activePitchClasses": count, "candidates": [Obj]()]
        guard count >= 4, floor > 0.000001 else { return none }
        let mean = x.reduce(0, +) / 12
        let variance = x.reduce(0) { $0 + ($1 - mean) * ($1 - mean) }
        guard variance > 1e-14, variance > 0.025 * mean * mean else { return none }
        var list = [(name: String, score: Double)]()
        for (m, profile) in weights.enumerated() {
            let center = profile.reduce(0, +) / 12
            let spread = profile.reduce(0) { $0 + ($1 - center) * ($1 - center) }
            for root in 0..<12 {
                var sum = 0.0
                for i in 0..<12 { sum += (x[(i + root) % 12] - mean) * (profile[i] - center) }
                list.append((pitch[root] + (m == 0 ? " major" : " minor"), sum / sqrt(spread * variance)))
            }
        }
        list.sort { $0.score > $1.score }
        let result = list.prefix(3).map { ["name": $0.name, "correlation": studioRound($0.score, 1000)] as Obj }
        let margin = list[0].score - list[1].score
        return [
            "candidates": result, "reliable": count >= 5 && list[0].score > 0.62 && margin > 0.08,
            "margin": studioRound(margin, 1000), "activePitchClasses": count,
        ]
    }
    struct Chord {
        let name: String
        let score: Double
    }
    static func triad(_ x: [Double]) -> Chord? {
        let sum = x.reduce(0, +)
        let magnitude = sqrt(x.reduce(0) { $0 + $1 * $1 })
        guard sum > 1e-6 else { return nil }
        var found = [Chord]()
        for i in pitch.indices {
            for third in [4, 3] {
                let root = x[i]
                let mid = x[(i + third) % 12]
                let high = x[(i + 7) % 12]
                let total = root + mid + high
                guard min(root, mid, high) >= sum * 0.054, total > sum * 0.55 else { continue }
                let score = total / (magnitude * sqrt(3))
                found.append(Chord(name: pitch[i] + (third == 3 ? "m" : ""), score: score))
            }
        }
        found.sort { $0.score > $1.score }
        guard let best = found.first, best.score >= 0.73,
            best.score - (found.dropFirst().first?.score ?? 0) >= 0.018
        else { return nil }
        return best
    }
    static func describe(_ scan: StudioSpectrum.Scan, duration: Double) -> Obj {
        let peak = scan.intervals.map(\.level).max() ?? 0
        var ranges = [(start: Double, end: Double, name: String, score: Double, windows: Int)]()
        var contour = [Double](repeating: 0, count: 12)
        for (i, f) in scan.intervals.enumerated() {
            let start = Double(i) * scan.step
            let end = min(duration, start + scan.step)
            let pronounced = f.level > max(1e-12, peak * 0.0004)
            let chord = pronounced ? triad(f.chroma) : nil
            let name = chord?.name ?? "?"
            if pronounced {
                for n in contour.indices { contour[n] += f.chroma[n] }
            }
            if let last = ranges.last, last.name == name {
                ranges[ranges.count - 1] = (last.start, end, name, last.score + (chord?.score ?? 0), last.windows + 1)
            } else {
                ranges.append((start, end, name, chord?.score ?? 0, 1))
            }
        }
        let chords = ranges.prefix(96).map { v -> Obj in
            let offset = Int((v.start / scan.step).rounded())
            var support = [Double](repeating: 0, count: 12)
            for row in scan.intervals.dropFirst(offset).prefix(v.windows) {
                for i in support.indices { support[i] += row.chroma[i] }
            }
            let total = support.reduce(0, +)
            let evidence: [Obj] = support.indices.filter { support[$0] > total * 0.055 }.sorted {
                support[$0] > support[$1]
            }.prefix(6).map { i in ["pitchClass": pitch[i], "share": studioRound(support[i] / total, 1000)] }
            return compact([
                "from": studioRound(v.start, 1000), "to": studioRound(v.end, 1000), "chord": v.name,
                "prominentPitches": v.name == "?" ? nil : evidence,
                "similarity": v.name == "?" ? nil : studioRound(v.score / Double(v.windows), 1000),
            ])
        }
        let sum = contour.reduce(0, +)
        return [
            "pitchClassOrder": pitch, "chroma": contour.map { sum > 0 ? studioRound($0 / sum, 1000) : 0 },
            "key": key(contour), "windowSeconds": scan.step, "chords": chords, "omitted": ranges.count - chords.count,
            "model":
                "A440, equal temperament. Major/minor triad hypotheses, ? for insufficient evidence. Extra pitch classes can be melody, extensions or harmonics. No voicing or octave claim.",
        ]
    }
}
