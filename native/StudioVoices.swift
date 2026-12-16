import Foundation

/// A small polyphonic sketch for reviewing references. No source separation or
/// instrument classifier is implied. Use both channels' power, including side.
struct StudioVoices {
    struct Pitch {
        let midi: Int, hz: Double, relative: Double
    }
    struct Span {
        let midi: Int, start: Double
        var last: Double, hz: Double, weight: Double, observations: Int
        mutating func extend(_ p: Pitch, _ time: Double) {
            last = time
            weight += p.relative
            hz += p.hz
            observations += 1
        }
    }
    var active = [Int: Span](), spans = [Span]()
    var windows = 0, tonal = 0, overlap = 0, dense = 0
    mutating func analyze(_ power: [Double], step: Double, sum: Double, time: Double) {
        windows += 1
        var notes = [Pitch]()
        if sum > 1e-10 {
            let limit = min(power.count - 2, Int(2300 / step))
            if limit >= 3 {
                for k in 3...limit where power[k] > sum * 0.008 && power[k] > power[k - 1] && power[k] >= power[k + 1]
                {
                    let x = log(max(1e-18, power[k - 1]))
                    let y = log(power[k])
                    let z = log(max(1e-18, power[k + 1]))
                    let dx = max(-0.5, min(0.5, (x - z) / (2 * (x + z - 2 * y))))
                    let f = step * (Double(k) + dx)
                    guard f >= 48 else { continue }
                    let pitch = 69 + 12 * log2(f / 440)
                    if abs(pitch - pitch.rounded()) <= 0.44 {
                        notes.append(Pitch(midi: Int(pitch.rounded()), hz: f, relative: power[k] / sum))
                    }
                }
            }
        }
        let top = notes.map(\.relative).max() ?? 0
        // Suppress integer multiples explained by a sufficiently prominent
        // lower partial. This deliberately leaves true octave doublings uncertain.
        let kept = notes.filter { candidate in
            guard top > 0.028, candidate.relative >= max(0.012, top * 0.09) else { return false }
            return !notes.contains { base in
                if base.hz >= candidate.hz || base.relative < candidate.relative * 0.48 { return false }
                let ratio = candidate.hz / base.hz
                let nearest = ratio.rounded()
                return nearest >= 2 && nearest <= 10 && abs(12 * log2(ratio / nearest)) < 0.22
            }
        }.sorted { a, b in a.relative == b.relative ? a.midi < b.midi : a.relative > b.relative }
        var used = Set<Int>()
        for p in kept.prefix(6) where used.insert(p.midi).inserted {
            var v = active[p.midi] ?? Span(midi: p.midi, start: time, last: time, hz: 0, weight: 0, observations: 0)
            v.extend(p, time)
            active[p.midi] = v
        }
        if !used.isEmpty { tonal += 1 }
        if used.count >= 2 { overlap += 1 }
        if kept.count > 6 { dense += 1 }
        for k in Array(active.keys) where !used.contains(k) {
            if let v = active.removeValue(forKey: k), v.observations >= 3 { spans.append(v) }
        }
    }
    func report(duration: Double, step: Double) -> Obj {
        let ordered = (spans + Array(active.values)).filter { $0.observations >= 3 }.sorted {
            $0.start == $1.start ? $0.midi < $1.midi : $0.start < $1.start
        }
        let chosen = ordered.prefix(192)
        let list = chosen.map { v -> Obj in
            let hz = v.hz / Double(v.observations)
            return [
                "pitch": v.midi, "hz": studioRound(hz), "from": studioRound(max(0, v.start - step / 2), 1000),
                "to": studioRound(min(duration, v.last + step / 2), 1000),
                "relativePower": studioRound(v.weight / Double(v.observations), 10000),
            ]
        }
        var roles = [String]()
        if ordered.contains(where: { $0.midi <= 48 }) { roles.append("low_register") }
        if overlap > max(2, tonal / 8) { roles.append("simultaneous_pitches") }
        if ordered.contains(where: { $0.last - $0.start > 0.5 && $0.midi >= 55 }) {
            roles.append("sustained_mid_or_high")
        }
        if ordered.filter({ $0.last - $0.start < 0.27 }).count >= 5 { roles.append("short_attacks") }
        return [
            "notes": list, "totalCandidates": ordered.count, "truncated": ordered.count > list.count,
            "cues": roles, "overlapFraction": studioRound(Double(overlap) / Double(max(1, windows)), 1000),
            "pitchedFraction": studioRound(Double(tonal) / Double(max(1, windows)), 1000), "denseFrames": dense,
            "scope":
                "Approximate local seconds and MIDI pitch candidates from persistent peaks. May miss octave doubles, quiet notes and transients. Harmonics may be mistaken for notes. Confirm instruments and melody by listening.",
        ]
    }
}
