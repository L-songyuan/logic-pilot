import Foundation

/// Additional, fully reconstructible controls for an original Vital patch.
/// A table frame describes a real, single-cycle additive spectrum, not a file.
enum VitalMatrix {
    static let destinations = Set([
        "filter_1_cutoff", "filter_1_resonance", "filter_1_drive", "filter_1_blend",
        "osc_1_level", "osc_2_level", "osc_3_level", "osc_1_pan", "osc_2_pan", "osc_3_pan",
        "osc_1_wave_frame", "osc_2_wave_frame", "osc_3_wave_frame",
        "osc_1_tune", "osc_2_tune", "osc_3_tune", "osc_1_unison_detune", "osc_1_stereo_spread",
        "reverb_dry_wet", "delay_dry_wet", "chorus_dry_wet",
    ])
    static let sources = Set([
        "lfo_1", "lfo_2", "lfo_3", "lfo_4", "env_1", "env_2", "env_3", "env_4",
        "macro_control_1", "macro_control_2", "macro_control_3", "macro_control_4", "velocity", "mod_wheel",
    ])
    static func wave(_ harmonics: [Double]) throws -> String {
        guard (1...32).contains(harmonics.count),
            harmonics.allSatisfy({ (-1...1).contains($0) }),
            harmonics.contains(where: { abs($0) > 0.00001 })
        else { throw Problem("vital_harmonics", "Supply a nonempty spectrum of 1–32 signed partial amplitudes.") }
        var wave = [Double](repeating: 0, count: 2048)
        for (i, amplitude) in harmonics.enumerated() where amplitude != 0 {
            let phase = 2 * Double.pi * Double(i + 1) / 2048
            for j in wave.indices { wave[j] += amplitude * sin(Double(j) * phase) }
        }
        let gain = 0.97 / (wave.map(abs).max() ?? 1)
        return wave.map { Float($0 * gain).bitPattern.littleEndian }.withUnsafeBytes {
            Data($0).base64EncodedString()
        }
    }

    static func apply(_ spec: Obj, _ s: inout Obj) throws {
        if spec.isEmpty { return }
        guard var tables = s["wavetables"] as? [Obj], tables.count == 3, var lfos = s["lfos"] as? [Obj],
            lfos.count >= 4,
            var routes = s["modulations"] as? [Obj], routes.count >= 22
        else { throw Problem("vital_format", "Incompatible modulation matrix or wavetable layout.") }
        func set(_ name: String, _ value: Double) throws {
            guard value.isFinite && s.number(name) != nil else {
                throw Problem("vital_field", "Unknown numeric setting.", ["name": name])
            }
            s[name] = value
        }
        func unique(_ key: String, _ count: Int) throws -> [Obj] {
            let input = spec[key] as? [Obj] ?? []
            let ids = input.map { $0.int("index") }
            guard ids.allSatisfy({ (1...count).contains($0) }), Set(ids).count == ids.count else {
                throw Problem("vital_duplicate", "Use distinct, in-range indices.", ["section": key])
            }
            return input
        }
        for oscillator in try unique("oscillators", 3) {
            let index = oscillator.int("index")
            let prefix = "osc_\(index)_"
            if let level = oscillator.number("level") {
                try set(prefix + "on", level > 0 ? 1 : 0)
                try set(prefix + "level", level)
                try set(prefix + "destination", 0)
            }
            for (key, field) in [
                ("frame", "wave_frame"), ("pan", "pan"), ("semitones", "transpose"), ("voices", "unison_voices"),
                ("spread", "stereo_spread"),
            ] {
                if let x = oscillator.number(key) { try set(prefix + field, x) }
            }
            if let x = oscillator.number("cents") { try set(prefix + "tune", x / 100) }
            if let d = oscillator.number("detunePct"), d >= 0 { try set(prefix + "unison_detune", sqrt(d)) }
            if let frames = oscillator["frames"] as? [Obj] {
                var table = tables[index - 1]
                guard var groups = table["groups"] as? [Obj], groups.count == 1,
                    var parts = groups[0]["components"] as? [Obj], parts.count == 1,
                    parts[0].str("type") == "Wave Source",
                    (1...8).contains(frames.count), frames.first?.int("position") == 0
                else { throw Problem("vital_frames", "Use 1–8 frames starting at 0.") }
                var last = -1
                let keys: [Obj] = try frames.map {
                    let p = $0.int("position")
                    guard p > last, p <= 255, let harmonics = $0["harmonics"] as? [Double] else {
                        throw Problem(
                            "vital_frames", "Wavetable frame positions must increase from 0 to at most 255.")
                    }
                    last = p
                    return ["position": p, "wave_data": try wave(harmonics)]
                }
                parts[0]["keyframes"] = keys
                groups[0]["components"] = parts
                table["groups"] = groups
                table["name"] = "Harmonic \(index)"
                tables[index - 1] = table
            }
        }
        s["wavetables"] = tables
        for env in try unique("envelopes", 4) {
            let prefix = "env_\(env.int("index"))_"
            for key in ["attack", "decay", "release", "hold", "delay"] {
                if let x = env.number(key + "Ms") { try set(prefix + key, pow(x / 1000, 0.25)) }
            }
            if let x = env.number("sustain") { try set(prefix + "sustain", x) }
        }
        for lfo in try unique("lfos", 4) {
            let index = lfo.int("index")
            let prefix = "lfo_\(index)_"
            if let x = lfo.number("rateHz") {
                try set(prefix + "sync", 0)
                try set(prefix + "frequency", log2(x))
            }
            if let x = lfo.number("phase") { try set(prefix + "phase", x) }
            if let points = lfo["points"] as? [Obj] {
                guard (2...24).contains(points.count), points.first?.number("x") == 0, points.last?.number("x") == 1
                else {
                    throw Problem("vital_lfo", "Define 2–24 points from x=0 to x=1.")
                }
                var last = -1.0
                var xy = [Double]()
                var powers = [Double]()
                for p in points {
                    guard let x = p.number("x"), x > last, let y = p.number("value"), (0...1).contains(y)
                    else { throw Problem("vital_lfo", "LFO x coordinates must strictly increase.") }
                    xy += [x, 1 - y]
                    powers.append(p.number("power") ?? 0)
                    last = x
                }
                lfos[index - 1] = [
                    "name": "Contour \(index)", "num_points": points.count, "points": xy, "powers": powers,
                    "smooth": lfo.flag("smooth"),
                ]
            }
        }
        s["lfos"] = lfos
        if let n = spec.number("polyphony") { try set("polyphony", n) }
        if let n = spec.number("glideMs") { try set("portamento_time", log2(n / 1000)) }
        if let legato = spec["legato"] as? Bool { try set("legato", legato ? 1 : 0) }
        if let n = spec.number("filterBlend") { try set("filter_1_blend", n) }
        if let n = spec.number("driveDb") { try set("filter_1_drive", n) }
        for (index, v) in (spec["macros"] as? [Double] ?? []).enumerated() {
            try set("macro_control_\(index+1)", v)
        }
        let items = spec["routes"] as? [Obj] ?? []
        guard items.count <= 16 else { throw Problem("vital_routes", "Use at most sixteen routes.") }
        let from = spec.flag("replaceRoutes") ? 0 : 6
        if from == 0 {
            for i in 0..<6 {
                routes[i] = ["source": "", "destination": ""]
                try set("modulation_\(i+1)_amount", 0)
                try set("modulation_\(i+1)_bipolar", 0)
            }
        }
        var used = Set(routes.prefix(from).map { $0.str("source") + "|" + $0.str("destination") })
        for (j, route) in items.enumerated() {
            let source = route.str("source")
            let destination = route.str("destination")
            guard sources.contains(source), destinations.contains(destination),
                used.insert(source + "|" + destination).inserted, let amount = route.number("amount"),
                (-1...1).contains(amount)
            else { throw Problem("vital_routes", "Use a supported source and target. Each pair must be unique.") }
            let i = from + j
            routes[i] = ["source": source, "destination": destination]
            try set("modulation_\(i+1)_amount", amount)
            try set("modulation_\(i+1)_bipolar", route.flag("bipolar") ? 1 : 0)
            try set("modulation_\(i+1)_power", route.number("power") ?? 0)
        }
        s["modulations"] = routes
    }
}
