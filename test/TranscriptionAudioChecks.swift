import Foundation

/// Synthetic test tones, deterministic noise and temporary WAVs only.
enum TranscriptionAudioChecks {
    static func run() throws {
        try run(in: fm.temporaryDirectory)
    }
    static func run(in directory: URL) throws {
        let root = directory.appendingPathComponent("AudioComparison-" + UUID().uuidString)
        try fm.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: root) }
        let rate = 16000
        func check(_ ok: Bool, _ label: String) throws {
            guard ok else { throw Problem("comparison_test", label) }
        }
        func tone(_ hz: Double, _ t: Double) -> Double { sin(2 * Double.pi * hz * t) }
        func file(_ name: String, _ hz: Int = 16000, mono: Bool = false, _ sample: (Double, Int) -> (Double, Double))
            throws -> String
        {
            var pcm = [Int16]()
            for i in 0..<(2 * hz) {
                let (l, r) = sample(Double(i) / Double(hz), i)
                pcm.append(Int16((l * 32000).rounded()))
                if !mono { pcm.append(Int16((r * 32000).rounded())) }
            }
            let path = root.appendingPathComponent(name + ".wav")
            try wav(pcm, channels: mono ? 1 : 2, rate: hz).write(to: path, options: .withoutOverwriting)
            return path.path
        }
        func compare(_ ref: String, _ candidate: String, _ options: Obj = [:]) throws -> Obj {
            let args: Obj = ["referencePath": ref, "candidatePath": candidate, "seconds": 2.0]
            let result = try TranscriptionAudio.compare(args.merging(options) { _, v in v })
            let bytes = try JSONSerialization.data(withJSONObject: result)
            try check(result.str("status") == "observed" && bytes.count < 32000, "Invalid comparison output.")
            return result
        }
        func score(_ r: Obj, _ name: String) throws -> Double {
            guard let d = (r["metrics"] as? Obj)?[name] as? Obj, let n = d.number("score"),
                let confidence = d.number("confidence"),
                (0...100).contains(n), (0...1).contains(confidence)
            else { throw Problem("comparison_test", "Missing or unbounded " + name) }
            return n
        }
        func signal(_ i: Int) -> (Double, Double) {
            guard i >= 0 && i < 2 * rate else { return (0, 0) }
            let t = Double(i) / Double(rate)
            var x = UInt32(i) &* 0x9E37_79B9
            x = (x ^ (x >> 16)) &* 0x85eb_ca6b
            let hiss = Double(x >> 16) / 65536 - 0.5
            let pulse = exp(-12 * t.truncatingRemainder(dividingBy: 0.37))
            let body = 0.24 * hiss + 0.22 * pulse * tone(87, t) + 0.09 * tone(493, t)
            let side = 0.055 * tone(1337, t)
            return (body + side, body - side)
        }
        let dry = try file("dry") { _, i in signal(i) }
        let delayed = try file("delayed") { _, i in
            let (l, r) = signal(i - 272)
            return (l * 0.5, r * 0.5)
        }
        let restored = try compare(dry, delayed, ["candidateGainDb": -6.020599913])
        let lock = restored["alignment"] as! Obj
        try check(lock.flag("accepted") && lock.number("offsetMs") == 17, "Known positive lag.")
        let dims = ["timbre", "dynamics", "bass", "space", "master"]
        for dim in dims { try check(try score(restored, dim) > 98, "Restored " + dim) }
        let raw = try compare(delayed, dry)
        try check((raw["alignment"] as! Obj).number("offsetMs") == -17, "Known negative lag.")
        try check(try score(raw, "master") < 75 && score(raw, "timbre") > 98, "Separate loudness from tone.")
        try check(abs(((raw["measurements"] as! Obj).number("levelDeltaDb") ?? 0) - 6.02) < 0.1, "Retain raw gain.")
        let fixed = try compare(dry, delayed, ["alignmentMs": 0])
        try check(!(fixed["alignment"] as! Obj).flag("accepted"), "Alignment disable.")
        let pulse = try file("pulse") { t, i in
            let (l, r) = signal(i)
            let gain = t < 0.7 || t > 1.5 ? 1.0 : (tone(13, t) > 0 ? 0.18 : 1.7)
            return (l * gain, r * gain)
        }
        let moves = try compare(dry, pulse)
        try check(try score(moves, "dynamics") < 88, "Local envelope change.")
        try check(
            (moves["issues"] as! [Obj]).contains {
                $0.str("dimension") == "dynamics" && (0.65...1.55).contains($0.number("at") ?? -1)
            }, "Local issue timing.")
        let inverted = try file("phase") { _, i in
            let (l, r) = signal(i)
            return (l, -r)
        }
        let phase = try compare(dry, inverted)
        try check(try score(phase, "space") < 45 && score(phase, "timbre") > 99, "Stereo phase.")
        let a = try file("lowFirst") { t, _ in
            let v = 0.3 * tone(t < 1 ? 80 : 880, t)
            return (v, v)
        }
        let b = try file("lowLast") { t, _ in
            let v = 0.3 * tone(t < 1 ? 880 : 80, t)
            return (v, v)
        }
        let swapped = try compare(a, b)
        try check(
            try score(swapped, "timbre") < 30 && score(swapped, "bass") < 30, "Same average spectrum in wrong order.")
        let high = try file("high", 22050, mono: true) { t, _ in (0.3 * tone(880, t), 0) }
        let short = try compare(high, a, ["seconds": 0.25, "candidateStart": 1.25])
        try check((short["measurements"] as! Obj).str("matching") == "rms_fallback", "Short-window RMS.")
        try check(!(short["alignment"] as! Obj).flag("accepted"), "Reject ambiguous periodic lag.")
        let missing = (short["unavailable"] as! [Obj]).map { $0.str("dimension") }
        try check(missing.contains("space"), "Insufficient stereo evidence.")
        let noBass = ((short["metrics"] as! Obj)["bass"] as! Obj)["details"] as! Obj
        try check(noBass.str("evidence") == "both_below_threshold", "Measured absence of low frequencies.")
        let steady = try compare(high, high)
        let low = (steady["metrics"] as! Obj)["bass"] as! Obj
        try check(
            (low.number("confidence") ?? 0) >= 0.6 && low.number("score") == 100, "Sustained absence of low energy.")
        let brief = try compare(dry, dry, ["seconds": 0.4])
        for dim in dims { try check(try score(brief, dim) == 100, "Finite short-window " + dim) }
        let split = try file("split") { t, _ in (0.3 * tone(450, t), 0.3 * tone(2100, t)) }
        let mirrored = try file("mirrored") { t, _ in (0.3 * tone(2100, t), 0.3 * tone(450, t)) }
        try check(try score(compare(split, mirrored), "space") < 45, "Swapped stereo placement by frequency.")
        let dc = try file("constant") { _, _ in (0.2, 0.2) }
        let silence = try file("silence") { _, _ in (0, 0) }
        for options: Obj in [
            ["seconds": 0.24], ["seconds": 601], ["seconds": true], ["candidateStart": 0.3], ["alignmentMs": 101],
            ["candidateGainDb": 1], ["candidatePath": silence], ["candidatePath": dc],
        ] {
            do {
                _ = try compare(dry, dry, options)
                throw Problem("comparison_test", "An invalid input was accepted.")
            } catch let error as Problem where ["comparison_silent", "comparison_range"].contains(error.code) {}
        }
    }
}
