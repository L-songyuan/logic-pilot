import Foundation

/// Author a new patch from a clean Vital instance. No external preset, sample
/// archive, executable code or remote data is accepted by this interface.
struct VitalDesign {
    static let styles = ["pad", "bass", "pluck", "keys", "lead"]
    static let waves = ["sine", "triangle", "saw", "pulse", "glass", "velvet"]
    static let bounds: [String: ClosedRange<Double>] = [
        "attackMs": 0.2...8000, "decayMs": 1...8000, "sustain": 0...1, "releaseMs": 5...8000,
        "cutoffHz": 30...17500, "resonance": 0...0.9, "unison": 1...8, "detunePct": 0...45,
        "width": 0...1, "tone": 0...1, "secondLevel": 0...0.65, "secondSemitones": (-24)...24,
        "chorus": 0...0.55, "reverb": 0...0.6, "delay": 0...0.4,
        "motionHz": 0.03125...8, "motionDepth": 0...0.22, "contour": 0...0.45, "levelDb": (-36)...0,
    ]
    static let keys = [
        "attackMs", "decayMs", "sustain", "releaseMs", "cutoffHz", "resonance", "unison", "detunePct",
        "width", "tone", "secondLevel", "secondSemitones", "chorus", "reverb", "delay", "motionHz", "motionDepth",
        "contour", "levelDb",
    ]

    let name: String, style: String, wave: String
    var controls: [String: Double]
    let changes: [Obj]
    let matrix: Obj
    init(_ args: Obj) throws {
        let style = args.str("style").isEmpty ? "pad" : args.str("style")
        let initial: [Double]
        let baseName: String
        let shape: String
        switch style {
        case "pad":
            baseName = "柔光弦乐铺底"
            shape = "velvet"
            initial = [
                680, 1550, 0.76, 2350, 1850, 0.19, 5, 3.4, 0.92, 0.46, 0.31, 12, 0.23, 0.29, 0.06, 0.091, 0.067, 0.04,
                -13,
            ]
        case "bass":
            baseName = "低音合成贝斯"
            shape = "saw"
            initial = [5, 285, 0.54, 165, 430, 0.24, 1, 0, 0, 0.63, 0.47, -12, 0, 0, 0, 0.4, 0, 0.22, -10]
        case "pluck":
            baseName = "清亮拨弦琴"
            shape = "triangle"
            initial = [
                3, 270, 0.09, 430, 1700, 0.26, 3, 1.4, 0.64, 0.5, 0.26, 12, 0.08, 0.14, 0.125, 0.15, 0.022, 0.25, -10,
            ]
        case "keys":
            baseName = "玻璃电钢琴"
            shape = "glass"
            initial = [
                12, 970, 0.38, 1100, 4100, 0.11, 2, 0.8, 0.65, 0.28, 0.2, 12, 0.13, 0.19, 0.05, 0.18, 0.024, 0.09,
                -11,
            ]
        case "lead":
            baseName = "脉冲主奏合成器"
            shape = "pulse"
            initial = [
                48, 465, 0.7, 420, 2750, 0.18, 3, 2.8, 0.62, 0.64, 0.28, 0, 0.12, 0.115, 0.09, 0.33, 0.038, 0.075,
                -12,
            ]
        default: throw Problem("vital_style", "Use pad, bass, pluck, keys or lead.")
        }
        let text = args.str("name").isEmpty ? baseName : args.str("name")
        guard text.utf8.count <= 120, text.first != ".", !text.trimmingCharacters(in: .whitespaces).isEmpty,
            !text.unicodeScalars.contains(where: {
                CharacterSet.controlCharacters.contains($0) || "/:\\".unicodeScalars.contains($0)
            })
        else { throw Problem("vital_name", "Use a short, printable preset name without path separators.") }
        name = text
        self.style = style
        wave = args.str("wave").isEmpty ? shape : args.str("wave")
        guard Self.waves.contains(wave) else { throw Problem("vital_wave", "Unknown oscillator shape.") }
        var params = Dictionary(uniqueKeysWithValues: zip(Self.keys, initial))
        let edits = args["controls"] as? Obj ?? [:]
        for (key, v) in edits {
            guard let range = Self.bounds[key], let num = v as? NSNumber, num.doubleValue.isFinite,
                range.contains(num.doubleValue),
                !(["unison", "secondSemitones"].contains(key) && num.doubleValue.rounded() != num.doubleValue)
            else { throw Problem("vital_range", "Control outside its supported design range.", ["control": key]) }
            params[key] = num.doubleValue
        }
        controls = params
        matrix = args["matrix"] as? Obj ?? [:]
        changes = args["changes"] as? [Obj] ?? []
    }

    var recipe: Obj {
        compact([
            "style": style, "wave": wave, "name": name, "controls": controls, "changes": changes,
            "matrix": matrix.isEmpty ? nil : matrix,
        ])
    }

    static func waveData(_ wave: String, _ brightness: Double) -> String {
        // A periodic single-cycle table generated from a short additive series.
        // Each keyframe is authored here. No factory bank or samples are copied.
        var points = [Float](repeating: 0, count: 2048)
        let harmonics = wave == "sine" ? 1 : 32
        for h in 1...harmonics {
            let n = Double(h)
            let a: Double
            switch wave {
            case "sine": a = 1
            case "triangle": a = h % 2 == 0 ? 0 : (h % 4 == 1 ? 1 : -1) / pow(n, 2.35 - brightness * 0.7)
            case "pulse": a = sin(n * Double.pi * (0.5 - 0.28 * brightness)) / n
            case "saw": a = 1 / pow(n, 1.7 - 0.8 * brightness)
            case "glass":
                a =
                    ([1: 1.0, 2: 0.45, 3: 0.13, 5: 0.3, 8: 0.18, 11: 0.08, 16: 0.045][h] ?? 0)
                    * (h == 1 ? 1 : 0.25 + brightness)
            default: a = pow(n, -1.22) * (h % 2 == 0 ? 0.22 + 0.36 * brightness : 1.0)
            }
            if a == 0 { continue }
            let gain = a * exp(-(n - 1) / (2.6 + 24 * brightness))
            for i in points.indices {
                let t = 2 * Double.pi * n * Double(i) / 2048
                points[i] += Float(sin(t) * gain)
            }
        }
        let top = max(0.00001, points.map { abs($0) }.max() ?? 0)
        let raw = points.map { ($0 / top * 0.97).bitPattern.littleEndian }
        return raw.withUnsafeBytes { Data($0).base64EncodedString() }
    }
    func make(_ initial: Obj) throws -> Obj {
        var state = initial
        guard var s = initial["settings"] as? Obj, var tables = s["wavetables"] as? [Obj], tables.count == 3,
            var routes = s["modulations"] as? [Obj], routes.count >= 6,
            routes.prefix(6).allSatisfy({ $0.str("source").isEmpty && $0.str("destination").isEmpty })
        else { throw Problem("vital_template", "Unsupported Vital initial state. No output was written.") }
        state["author"] = "Logic Pilot"
        state["comments"] = "Original additive oscillators. Macros shape the filter, spectrum, room and stereo image."
        state["preset_name"] = name
        state["preset_style"] =
            ["pad": "Pad", "bass": "Bass", "pluck": "Pluck", "lead": "Lead", "keys": "Keys"][style]
        for i in tables.indices {
            let shape = i == 0 ? wave : (i == 1 ? (style == "bass" ? "sine" : "triangle") : "sine")
            guard var groups = tables[i]["groups"] as? [Obj], groups.count == 1,
                var components = groups[0]["components"] as? [Obj], components.count == 1,
                components[0].str("type") == "Wave Source"
            else { throw Problem("vital_table", "Vital's initial wavetable layout changed.") }
            let positions = shape == "sine" ? [0] : [0, 128, 255]
            let frames = positions.map { p in
                ["position": p, "wave_data": Self.waveData(shape, Double(p) / 255)] as Obj
            }
            components[0]["keyframes"] = frames
            groups[0]["components"] = components
            tables[i]["groups"] = groups
            tables[i]["name"] = shape.capitalized
            tables[i]["author"] = "Logic Pilot"
        }
        s["wavetables"] = tables
        // Replace the unused default sample with deterministic original noise.
        // The sampler is disabled until explicitly turned on by an author.
        if var sample = s["sample"] as? Obj, sample.int("length") == 44100 {
            var seed: UInt32 = 0x5054_3632
            var values = [Int16]()
            values.reserveCapacity(44100)
            for _ in 0..<44100 {
                seed ^= seed << 13
                seed ^= seed >> 17
                seed ^= seed << 5
                values.append((Int16(truncatingIfNeeded: seed) / 2).littleEndian)
            }
            sample["name"] = "Soft White Noise"
            sample["samples"] = values.withUnsafeBytes { Data($0).base64EncodedString() }
            s["sample"] = sample
        }
        s["sample_on"] = 0.0
        func set(_ key: String, _ value: Double) throws {
            guard s.number(key) != nil, value.isFinite else {
                throw Problem("vital_setting", "This version does not expose the required setting.", ["key": key])
            }
            s[key] = value
        }
        func c(_ key: String) -> Double { controls[key] ?? 0 }
        for (key, field) in [("attack", "attackMs"), ("decay", "decayMs"), ("release", "releaseMs")] {
            try set("env_1_" + key, pow(c(field) / 1000, 0.25))
        }
        try set("env_1_sustain", c("sustain"))
        try set("env_2_attack", pow(0.003, 0.25))
        try set("env_2_decay", pow(min(1.8, c("decayMs") / 1100), 0.25))
        try set("env_2_sustain", 0)
        try set("env_2_release", pow(0.20, 0.25))
        try set("osc_1_on", 1)
        try set("osc_1_wave_frame", 255 * c("tone"))
        try set("osc_1_unison_voices", c("unison"))
        try set("osc_1_unison_detune", sqrt(c("detunePct")))
        try set("osc_1_stereo_spread", c("width"))
        try set("osc_1_level", 0.71)
        try set("osc_1_destination", 0)
        try set("osc_2_destination", 0)
        try set("osc_2_on", c("secondLevel") > 0 ? 1 : 0)
        try set("osc_2_level", c("secondLevel"))
        try set("osc_2_transpose", c("secondSemitones"))
        try set("osc_2_wave_frame", 108)
        try set("osc_2_tune", style == "bass" ? 0 : 0.034)
        try set("osc_3_on", 0)
        for i in 1...3 { try set("osc_\(i)_random_phase", 0) }
        try set("filter_1_on", 1)
        try set("filter_1_mix", 1)
        try set("filter_1_resonance", c("resonance"))
        try set("filter_1_cutoff", 69 + 12 * log2(c("cutoffHz") / 440))
        for k in ["chorus", "reverb", "delay"] {
            try set(k + "_on", c(k) > 0 ? 1 : 0)
            try set(k + "_dry_wet", c(k))
        }
        try set("reverb_size", style == "pad" ? 0.72 : 0.42)
        try set("reverb_decay_time", log2(style == "pad" ? 3.1 : 1.18))
        try set("delay_feedback", 0.27)
        try set("lfo_1_sync", 0)
        try set("lfo_1_frequency", log2(c("motionHz")))
        try set("volume", pow(80 + c("levelDb"), 2))
        try set("velocity_track", 0.38)
        let mods: [(String, String, Double, Bool)] = [
            ("lfo_1", "filter_1_cutoff", c("motionDepth"), true),
            ("env_2", "filter_1_cutoff", c("contour"), false),
            ("macro_control_1", "filter_1_cutoff", 0.22, false),
            ("macro_control_2", "osc_1_wave_frame", 0.42, false),
            ("macro_control_3", "reverb_dry_wet", 0.28, false),
            ("macro_control_4", "osc_1_stereo_spread", -0.75, false),
        ]
        for (i, mod) in mods.enumerated() {
            routes[i] = ["source": mod.0, "destination": mod.1]
            try set("modulation_\(i+1)_amount", mod.2)
            try set("modulation_\(i+1)_bipolar", mod.3 ? 1 : 0)
        }
        s["modulations"] = routes
        for (i, label) in ["Light", "Shape", "Room", "Narrow"].enumerated() { state["macro\(i+1)"] = label }
        try VitalMatrix.apply(matrix, &s)
        state["settings"] = s
        return state
    }
}
