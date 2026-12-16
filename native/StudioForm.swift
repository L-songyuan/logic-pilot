import Foundation

/// Contrast between two adjacent, multi-frame windows, followed by a
/// recurrence test on the resulting sections. Labels do not infer song form.
enum StudioForm {
    static func distance(_ a: BandFrame, _ b: BandFrame, threshold: Double) -> Double {
        if min(a.level, b.level) < threshold { return max(a.level, b.level) < threshold ? 0 : 1 }
        func variation(_ x: [Double], _ y: [Double]) -> Double {
            let s = x.reduce(0, +)
            let t = y.reduce(0, +)
            if min(s, t) < 1e-12 { return 0 }
            return min(1, zip(x, y).reduce(0.0) { $0 + abs($1.0 / s - $1.1 / t) } / 2)
        }
        let bands = variation(a.energy, b.energy)
        let chroma = variation(a.chroma, b.chroma)
        let gain = min(1, abs(10 * log10(max(1e-15, a.level) / max(1e-15, b.level))) / 12)
        return 0.5 * bands + 0.28 * chroma + 0.22 * gain
    }
    static func describe(_ data: StudioSpectrum.Scan, start: Double, duration: Double) -> Obj {
        let x = data.intervals
        let count = x.count
        let step = data.step
        let span = max(2, Int(ceil(2.5 / step)))
        let maximum = x.map(\.level).max() ?? 0
        guard count >= 2 * span, maximum > 1e-12 else {
            return ["available": false, "reason": "not_enough_active_windows"]
        }
        let floor = maximum * 0.0001
        func join(_ from: Int, _ to: Int) -> BandFrame {
            var frame = BandFrame()
            for i in from..<to { frame.add(x[i]) }
            return frame
        }
        var peaks = [(at: Int, score: Double)]()
        for i in span...(count - span) {
            let d = distance(join(i - span, i), join(i, i + span), threshold: floor)
            if d >= 0.24 { peaks.append((i, d)) }
        }
        peaks.sort { $0.score == $1.score ? $0.at < $1.at : $0.score > $1.score }
        var boundaries = [(at: Int, score: Double)]()
        for p in peaks where boundaries.count < 19 {
            if boundaries.allSatisfy({ abs($0.at - p.at) >= span }) { boundaries.append(p) }
        }
        boundaries.sort { $0.at < $1.at }
        let indexes = [0] + boundaries.map(\.at) + [count]
        var prototypes = [(String, BandFrame, Int)]()
        var parts = [Obj]()
        for i in 0..<(indexes.count - 1) {
            let from = Double(indexes[i]) * step
            let to = min(duration, Double(indexes[i + 1]) * step)
            guard to > from else { continue }
            let frame = join(indexes[i], indexes[i + 1])
            var label = "quiet"
            var previous: Int?
            var similarity: Double?
            if frame.level >= floor {
                let best = prototypes.map { ($0.0, distance(frame, $0.1, threshold: floor), $0.2) }.min {
                    $0.1 < $1.1
                }
                if let best, best.1 < 0.16 {
                    label = best.0
                    previous = best.2
                    similarity = studioRound(1 - best.1, 1000)
                } else {
                    label = String(UnicodeScalar(65 + prototypes.count)!)
                    prototypes.append((label, frame, i + 1))
                }
            }
            let center = (from + to) / 2
            let window = min(6, to - from)
            let bands = frame.shares
            let main = bands.indices.max { bands[$0] < bands[$1] } ?? 0
            parts.append(
                compact([
                    "section": i + 1, "label": label, "from": studioRound(from, 1000), "to": studioRound(to, 1000),
                    "listenStart": studioRound(start + center - window / 2, 1000),
                    "seconds": studioRound(window, 1000),
                    "similarTo": previous, "similarity": similarity,
                    "dominantBand": frame.level >= floor ? StudioSpectrum.names[main] : nil,
                    "change": i > 0 ? studioRound(boundaries[i - 1].score, 1000) : nil,
                ]))
        }
        return [
            "available": true, "parts": parts, "step": step,
            "repeated": parts.filter { $0["similarTo"] != nil }.count,
            "scope":
                "Similar mean spectral, chroma and energy profiles only. Letters are review groups, not confirmed repeats, instrument names or verse/chorus labels. Times relative to excerpt except listenStart.",
        ]
    }
}
