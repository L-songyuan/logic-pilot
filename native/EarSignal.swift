import Foundation

// Fixed, nonmusical fixtures. A common oscillator, time base, noise sequence,
// channel count and window length inside every comparison. No ADC or speakers.
enum EarSignal {
    static let rate = 24000
    static let tasks = [
        "pitch": "哪段的基音更高？",
        "pulses": "哪段有更多次彼此分离的起音？",
        "attack": "哪段从无声升到稳定音量的时间更长？",
        "decay": "哪段的尾音衰减得更慢？",
        "brightness": "哪段听起来更明亮，含有更多高次谐波？",
        "tremolo": "哪段的音量周期性起伏得更快？",
        "echo": "哪段有更明显的延迟重复声？",
        "accent": "相对其他三次，哪段的最后一次起音更强？",
        "timing": "哪段第三声相对均匀节拍更靠后？",
        "noise": "哪段有更明显的高频沙沙声？",
        "width": "哪段的左右差异更明显、声场更宽？",
        "clipping": "哪段的削波失真更明显？",
    ]
    static func create(_ kind: String, subtle: Bool, high: Bool, hz: Double, seed: UInt64) -> StudioPCM {
        let n = Int(Double(rate) * 2.0)
        var l = [Float](repeating: 0, count: n)
        var r = l
        var noise = seed | 1
        func strength(_ a: Double, _ b: Double, _ c: Double) -> Double { high ? (subtle ? b : c) : a }
        let f = hz * (kind == "pitch" ? strength(1, 1.059463, 1.68) : 1)
        let step = 2 * Double.pi * f
        let width = kind == "width" ? strength(0, 0.24, 0.86) : 0
        let grit = kind == "clipping" ? strength(0.8, 1.3, 6) : 0.8
        let highPart = kind == "brightness" ? strength(0.015, 0.11, 0.55) : 0
        let noiseGain = kind == "noise" ? strength(0, 0.035, 0.26) : 0
        let length = kind == "pulses" ? Int(strength(3, 4, 6)) : 4
        let shift = kind == "timing" ? strength(0, 0.045, 0.18) : 0
        let attack = kind == "attack" ? strength(0.008, 0.11, 0.59) : 0.012
        let tail = kind == "decay" ? strength(0.085, 0.17, 0.45) : 0.22
        let rateHz = kind == "tremolo" ? strength(2.5, 3.5, 8) : 0
        let repeatGain = kind == "echo" ? strength(0, 0.32, 0.69) : 0
        let accent = kind == "accent" ? strength(0.75, 1.10, 2.1) : 1
        for i in 0..<n {
            let t = Double(i) / Double(rate) - 0.055
            guard t >= 0 else { continue }
            let phi = step * t
            let env: Double
            switch kind {
            case "pulses", "timing", "accent":
                let j = Int(t * Double(length) / 1.88)
                let d = t - Double(j) * 1.88 / Double(length) - (j == 2 ? shift : 0)
                guard j < length, d >= 0, d < 0.18 else { continue }
                env = min(1, d / 0.006) * min(1, (0.18 - d) / 0.03) * (j == 3 ? accent : 1)
            case "echo":
                let cycle = t.truncatingRemainder(dividingBy: 0.98)
                let j = Int(cycle / 0.29)
                let d = cycle - Double(j) * 0.29
                guard j < 3, d < 0.18 else { continue }
                env =
                    min(1, d / 0.003) * exp(-d / 0.052) * min(1, (0.18 - d) / 0.01)
                    * (j == 0 ? 1 : pow(repeatGain, Double(j)))
            case "decay":
                env = min(1, t / 0.008) * exp(-max(0, t - 0.14) / tail)
            default:
                env = min(1, t / attack) * (1 + 0.66 * sin(2 * Double.pi * t * rateHz))
            }
            noise ^= noise << 13
            noise ^= noise >> 7
            noise ^= noise << 17
            let hiss = Double(Int32(truncatingIfNeeded: noise)) / Double(Int32.max)
            let fade = 0.15 * env * min(1, Double(n - i) / 1450)
            let center =
                (max(-1, min(1, sin(phi) * grit)) + highPart * (sin(6 * phi) + 0.7 * sin(11 * phi)) + hiss * noiseGain)
            let side = width * sin(phi * 1.019)
            l[i] = Float(fade * (center + side))
            r[i] = Float(fade * (center - side))
        }
        return StudioPCM(rate: rate, left: l, right: r)
    }
    static func issue(_ a: Obj) throws -> Obj {
        let kind = a.str("skill")
        guard let task = tasks[kind], a.flag("includeAudio") else {
            throw Problem("ear_request", "Select one task and request audio.")
        }
        let choice = ["A", "B", "same"].randomElement() ?? "same"
        let f = Double(Int.random(in: 170...510))
        let seed = UInt64.random(in: 1...UInt64.max)
        let common = Bool.random()
        let pair = ["A", "B"].map { letter in
            Listening.Take(
                pcm: create(
                    kind, subtle: a.str("difficulty") == "subtle", high: choice == "same" ? common : choice == letter,
                    hz: f, seed: seed), start: 0, label: letter, sourceChannels: 2)
        }
        let result = try Listening.compare(pair, target: -20, includeAudio: true)
        guard result.flag("matched"), let wave = result["_clips"] as? [String], wave.count == 2,
            (wave[0] == wave[1]) == (choice == "same")
        else {
            throw Problem(
                "ear_fixture", "Fixture loudness or content check failed.",
                compact([
                    "spread": result["spreadLU"], "target": result["commonLUFS"], "matched": result["matched"],
                    "equal": (result["_clips"] as? [String]).map { $0.first == $0.last },
                ]))
        }
        // The MCP layer strips the answer. No parameters or signal statistics
        // are placed in the public question.
        return observed(["skill": kind, "question": task, "seconds": 2, "_answer": choice, "_clips": wave])
    }
}
