import Foundation

/// Flag simultaneous, similarly loud contributions within a band. This is a
/// screening aid; panning, melodic intent and perceptual masking require ears.
struct StudioMasking {
    struct Stem {
        let track: Int
        let title: String
        let scan: StudioSpectrum.Scan
    }
    struct Pair: Hashable { let first: Int, second: Int, band: Int }
    struct Hit { var count = 0, best = 0.0, at = 0, first = 0.0, second = 0.0 }
    var stems = [Stem]()
    let step = 0.25

    func report(start: Double, seconds: Double) -> [Obj] {
        guard stems.count >= 2, let n = stems.first?.scan.intervals.count else { return [] }
        let reference = stems.map { $0.scan.full.level }.max() ?? 0
        guard reference > 1e-13 else { return [] }
        var hits = [Pair: Hit]()
        for j in 0..<n where Double(j) * step < seconds {
            for b in StudioSpectrum.names.indices {
                var pairs = [(i: Int, power: Double)]()
                for i in stems.indices {
                    let row = stems[i].scan.intervals[j]
                    let power = row.energy[b] / Double(max(1, row.count))
                    if power > max(1e-10, reference * 0.0005) && power > row.level * 0.018 {
                        pairs.append((i, power))
                    }
                }
                if pairs.count < 2 { continue }
                let loudest = pairs.sorted { $0.power == $1.power ? $0.i < $1.i : $0.power > $1.power }.prefix(4)
                for (rank, left) in loudest.enumerated() {
                    for right in loudest.dropFirst(rank + 1) {
                        guard right.power >= left.power * 0.20 else { continue }
                        let pair = Pair(first: min(left.i, right.i), second: max(left.i, right.i), band: b)
                        var h = hits[pair] ?? Hit()
                        h.count += 1
                        if right.power > h.best {
                            h.best = right.power
                            h.at = j
                            h.first = left.i == pair.first ? left.power : right.power
                            h.second = left.i == pair.first ? right.power : left.power
                        }
                        hits[pair] = h
                    }
                }
            }
        }
        let ranked = hits.filter { $0.value.count >= min(2, n) }.sorted { a, b in
            let x = a.value.best * sqrt(Double(a.value.count))
            let y = b.value.best * sqrt(Double(b.value.count))
            if x != y { return x > y }
            if a.key.first != b.key.first { return a.key.first < b.key.first }
            if a.key.second != b.key.second { return a.key.second < b.key.second }
            return a.key.band < b.key.band
        }
        return ranked.prefix(12).map { key, hit -> Obj in
            let a = stems[key.first]
            let b = stems[key.second]
            let band = key.band
            return [
                "tracks": [a.track, b.track], "names": [a.title, b.title], "band": StudioSpectrum.names[band],
                "rangeHz": [StudioSpectrum.edges[band], StudioSpectrum.edges[band + 1]],
                "at": studioRound(start + Double(hit.at) * step, 1000),
                "secondsTogether": min(seconds, Double(hit.count) * step),
                "levelDifferenceDb": studioRound(10 * log10(hit.first / hit.second)),
            ]
        }
    }
}
