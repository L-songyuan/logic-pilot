import Foundation

struct StudioReference {
    let start: Double, duration: Double
    let rate: Int, channels: Int
    let measurement: StudioMeasurement
    let spectra: StudioSpectrum.Scan
    let rhythm: Obj
    init(_ pcm: StudioPCM, start: Double, window: Double) throws {
        self.start = Double((start * Double(pcm.rate)).rounded()) / Double(pcm.rate)
        duration = pcm.duration
        rate = pcm.rate
        channels = pcm.channels
        measurement = try StudioMeasurement(pcm)
        spectra = try StudioSpectrum.analyze(pcm, step: window, harmonic: true)
        rhythm = StudioRhythm.inspect(pcm)
    }
    static func difference(_ a: BandFrame, _ b: BandFrame) -> [Obj] {
        guard a.level > 1e-14, b.level > 1e-14 else { return [] }
        return StudioSpectrum.names.indices.compactMap { i -> Obj? in
            let l = a.shares[i]
            let r = b.shares[i]
            guard max(l, r) >= 0.0001 else { return nil }
            return compact([
                "name": StudioSpectrum.names[i], "percentPointDelta": studioRound((l - r) * 100, 1000),
                "relativeDeltaDb": min(l, r) > 1e-9 ? studioRound(10 * log10(l / r)) : nil,
            ])
        }
    }
    static func delta(_ a: StudioMeasurement, _ b: StudioMeasurement) -> Obj {
        func diff(_ x: Double?, _ y: Double?) -> Double? {
            if let x, let y { return studioRound(x - y, 1000) }
            return nil
        }
        return compact([
            "loudnessLU": diff(a.lufs, b.lufs), "peakDb": diff(roundedDB(a.truePeak), roundedDB(b.truePeak)),
            "crestDb": diff(a.crestDb, b.crestDb), "correlation": diff(a.correlation, b.correlation),
            "sideEnergyRatio": diff(a.sideRatio, b.sideRatio),
        ])
    }
    func timeline() -> Obj {
        let items = spectra.intervals
        let group = max(1, Int(ceil(Double(items.count) / 48)))
        var segments = [Obj]()
        for pos in stride(from: 0, to: items.count, by: group) {
            var merged = BandFrame()
            for j in pos..<min(pos + group, items.count) { merged.add(items[j]) }
            let from = Double(pos) * spectra.step
            let to = min(duration, Double(pos + group) * spectra.step)
            let bins = measurement.bins
            let lo = min(bins.count, Int((from * 10).rounded()))
            let hi = min(bins.count, Int((to * 10).rounded()))
            let power = bins[lo..<hi].reduce(0, +) / Double(max(1, hi - lo))
            segments.append(
                compact([
                    "from": studioRound(from, 1000), "to": studioRound(to, 1000),
                    "levelLKFS": power > 1e-14 ? studioRound(-0.691 + 10 * log10(power)) : nil,
                    "centroidHz": merged.centroid,
                    "bassPercent": studioRound((merged.shares[0] + merged.shares[1]) * 100, 10),
                ]))
        }
        let levels = segments.compactMap { $0.number("levelLKFS") }
        var ranked = [(index: Int, score: Double)]()
        let maximum = items.map(\.level).max() ?? 0
        if maximum > 1e-10 && items.count > 1 {
            for i in 1..<items.count {
                let a = items[i - 1]
                let b = items[i]
                guard min(a.level, b.level) > maximum * 0.001 else { continue }
                let delta = abs(10 * log10(b.level / a.level))
                let spectral = zip(a.shares, b.shares).reduce(0.0) { $0 + abs($1.0 - $1.1) }
                let aSum = a.chroma.reduce(0, +)
                let bSum = b.chroma.reduce(0, +)
                let chromatic =
                    min(aSum, bSum) > 1e-6
                    ? zip(a.chroma, b.chroma).reduce(0.0) { $0 + abs($1.0 / aSum - $1.1 / bSum) } : 0
                let score = delta + spectral * 6 + 4.5 * chromatic
                if score >= 3 { ranked.append((i, score)) }
            }
        }
        var selected = [Int]()
        for v in ranked.sorted(by: { $0.score > $1.score }) where selected.count < 5 {
            if !selected.contains(where: { abs(Double($0 - v.index) * spectra.step) < 2 }) {
                selected.append(v.index)
            }
        }
        let moments = selected.sorted().map { i -> Obj in
            let time = Double(i) * spectra.step
            let listen = min(duration, 6)
            let pos = max(0, min(duration - listen, time - listen / 2))
            return [
                "at": studioRound(time, 1000), "listenStart": studioRound(start + pos, 1000),
                "seconds": studioRound(listen, 1000),
            ]
        }
        let peak = levels.max() ?? -200
        let audible = levels.filter { $0 >= peak - 40 }
        let spread = audible.count >= 3 ? studioRound(peak - (audible.min() ?? peak)) : nil
        return compact([
            "sections": segments, "reviewWindows": moments, "sectionRangeLU": spread,
            "scope":
                "Section levels are ungated K-weighted means. Changes in chroma, level or spectrum are review cues, not verse or chorus labels.",
        ])
    }
    func checks() -> [String] {
        var result = [String]()
        if measurement.peak == 0 { return ["silent"] }
        if measurement.fullScale > 0 { result.append("sample_at_full_scale") }
        if measurement.truePeak >= 1 { result.append("possible_intersample_overload") }
        if let corr = measurement.correlation, corr < 0.1 { result.append("check_mono_compatibility") }
        let bass = spectra.full.bassMid + spectra.full.bassSide
        if bass > spectra.full.total * 0.02 && spectra.full.bassSide > 0.4 * bass {
            result.append("check_low_end_in_mono")
        }
        if let crest = measurement.crestDb, crest < 6 { result.append("check_transients") }
        return result
    }
    var item: Obj {
        [
            "start": start, "seconds": duration, "sampleRate": rate, "channels": channels, "levels": measurement.item,
            "spectrum": spectra.full.summary, "rhythm": rhythm,
            "pitchSketch": spectra.voices.report(duration: duration, step: spectra.hopSeconds),
            "harmony": StudioHarmony.describe(spectra, duration: duration),
            "timeline": timeline(), "form": StudioForm.describe(spectra, start: start, duration: duration),
            "checks": checks(),
        ]
    }
    static func run(_ args: Obj) throws -> Obj {
        let start = args.number("start") ?? 0
        let seconds = args.number("seconds") ?? 30
        let window = args.number("chordSeconds") ?? 1
        guard (0.4...180).contains(seconds), (0.25...4).contains(window),
            ["inspect", "compare"].contains(args.str("action"))
        else {
            throw Problem("reference_range", "Use 0.4–180 seconds and a 0.25–4 second chord window.")
        }
        var input = args
        input["seconds"] = seconds
        let first = try StudioPCM.excerpt(input, maximum: 180)
        let otherStart = args.number("otherStart") ?? 0
        let secondary = compact([
            "_wave": args["_otherWave"], "_sha256": args["_otherSHA"], "_firstFrame": args["_otherFrame"],
            "path": args["otherPath"], "start": otherStart,
            "seconds": seconds,
        ])
        let second = args.str("action") == "compare" ? try StudioPCM.excerpt(secondary, maximum: 180) : nil
        let common = min(first.duration, second?.duration ?? first.duration)
        guard common >= 0.39999 else {
            throw Problem("reference_length", "Select a region with at least 400 ms of signal.")
        }
        let a = try StudioReference(
            first.prefix(Int((common * Double(first.rate)).rounded())), start: start, window: window)
        var out: Obj = [
            "analysis": a.item,
            "scope":
                "Local decoded media. Temporal estimates relative to each window, except listenStart (file seconds). Power bands cover 20 Hz to the smaller of 20 kHz and Nyquist. Tempo, chord and key candidates are heuristic, not an audio-model review. Quiet decile includes musical rests and is not an isolated noise measurement.",
        ]
        if let second {
            let b = try StudioReference(
                second.prefix(Int((common * Double(second.rate)).rounded())), start: otherStart, window: window)
            out["reference"] = b.item
            var change = delta(a.measurement, b.measurement)
            change["bands"] = difference(a.spectra.full, b.spectra.full)
            change["basis"] =
                "First minus reference. Compare normalized band shares, not EQ gain. Channel layouts and sample rates may differ."
            change["sameLayout"] = a.channels == b.channels && a.rate == b.rate
            out["difference"] = change
        }
        return observed(out)
    }
}
