import Foundation

func studioValue(_ a: Obj, _ key: String, _ bounds: ClosedRange<Double>, _ fallback: Double) throws -> Double {
    let x = a.number(key) ?? fallback
    guard x.isFinite, bounds.contains(x) else {
        throw Problem("mix_range", "Check " + key + " and the source sample rate.")
    }
    return x
}

// Normalized biquad coefficients based on the W3C Audio EQ Cookbook.
// State is separate for every channel, band and render.
struct StudioFilter {
    let c0: Double, c1: Double, c2: Double, d1: Double, d2: Double
    var a = 0.0, b = 0.0
    init(_ args: Obj, rate: Int) throws {
        let f = try studioValue(args, "hz", 15...min(20000, Double(rate) * 0.49), 0)
        let w = 2 * Double.pi * f / Double(rate)
        let c = cos(w)
        let s = sin(w)
        let gain = try studioValue(args, "gainDb", -18...18, 0)
        let q = try studioValue(args, "q", 0.2...12, 0.70710678118)
        let v = pow(10, gain / 40)
        let alpha = s / (2 * q)
        let x0: Double
        let x1: Double
        let x2: Double
        let y0: Double
        let y1: Double
        let y2: Double
        switch args.str("kind") {
        case "highPass", "lowPass":
            guard args["gainDb"] == nil else { throw Problem("filter_gain", "Pass filters have no gain.") }
            let high = args.str("kind") == "highPass"
            x0 = (high ? 1 + c : 1 - c) / 2
            x1 = high ? -2 * x0 : 2 * x0
            x2 = x0
            y0 = 1 + alpha
            y1 = -2 * c
            y2 = 1 - alpha
        case "lowShelf", "highShelf":
            guard args["q"] == nil else { throw Problem("shelf_q", "Shelf filters use unit slope. Remove q.") }
            let high = args.str("kind") == "highShelf"
            let dir = high ? 1.0 : -1.0
            let plus = v + 1
            let minus = v - 1
            let z = sqrt(2 * v) * s
            x0 = v * (plus + dir * minus * c + z)
            x1 = -2 * dir * v * (minus + dir * plus * c)
            x2 = v * (plus + dir * minus * c - z)
            y0 = plus - dir * minus * c + z
            y1 = 2 * dir * (minus - dir * plus * c)
            y2 = plus - dir * minus * c - z
        case "bell", "":
            x0 = 1 + alpha * v
            x1 = -2 * c
            x2 = 1 - alpha * v
            y0 = 1 + alpha / v
            y1 = -2 * c
            y2 = 1 - alpha / v
        default: throw Problem("mix_filter", "Unsupported filter type.")
        }
        c0 = x0 / y0
        c1 = x1 / y0
        c2 = x2 / y0
        d1 = y1 / y0
        d2 = y2 / y0
    }
    @inline(__always) mutating func process(_ x: Double) -> Double {
        let y = x * c0 + a
        a = x * c1 + b - y * d1
        b = x * c2 - y * d2
        return y
    }
}

struct StudioCompressor {
    let threshold: Double, slope: Double, attack: Double, release: Double, makeup: Double
    private var envelope = 0.0
    private(set) var maxReduction = 0.0, sum = 0.0, count = 0
    init(_ settings: Obj, rate: Int) throws {
        threshold = try studioValue(settings, "thresholdDb", -60 ... -1, -20)
        slope = 1 - 1 / (try studioValue(settings, "ratio", 1...20, 3))
        makeup = studioAmplitude(try studioValue(settings, "makeupDb", -12...12, 0))
        func coeff(_ seconds: Double) -> Double { 1 - exp(-1 / (seconds * Double(rate))) }
        attack = coeff(try studioValue(settings, "attackMs", 0.1...200, 18) / 1000)
        release = coeff(try studioValue(settings, "releaseMs", 10...1800, 130) / 1000)
    }
    @inline(__always) mutating func step(_ peak: Double) -> Double {
        envelope += (peak - envelope) * (peak > envelope ? attack : release)
        let excess = studioDb(envelope) - threshold
        let db: Double
        if excess <= -3 {
            db = 0
        } else if excess < 3 {
            db = slope * (excess + 3) * (excess + 3) / 12
        } else {
            db = slope * excess
        }
        maxReduction = max(maxReduction, db)
        sum += db
        count += 1
        return db > 0 ? makeup * studioAmplitude(-db) : makeup
    }
    var report: Obj {
        [
            "maxReductionDb": studioRound(maxReduction), "meanReductionDb": studioRound(sum / Double(max(1, count))),
            "detector": "linked peak, 6 dB soft knee",
        ]
    }
}

struct StudioStrip {
    var left = [StudioFilter](), right = [StudioFilter]()
    var dynamics: StudioCompressor?
    let gain: Double, width: Double, drive: Double, blend: Double
    init(_ a: Obj, rate: Int) throws {
        var filters = a["eq"] as? [Obj] ?? []
        guard filters.count <= 6 else { throw Problem("mix_bands", "Up to six EQ bands per strip.") }
        gain = studioAmplitude(try studioValue(a, "gainDb", -60...18, 0))
        drive = studioAmplitude(try studioValue(a, "driveDb", 0...24, 0))
        blend = try studioValue(a, "saturation", 0...1, 0)
        width = try studioValue(a, "widthPct", 0...200, 100) / 100
        if let hz = a.number("highPassHz") {
            filters.insert(["kind": "highPass", "hz": hz], at: 0)
        }
        for band in filters {
            if !["lowPass", "highPass"].contains(band.str("kind")), band.number("gainDb") == nil {
                throw Problem("mix_filter", "Bell and shelf filters require gainDb.")
            }
            left.append(try StudioFilter(band, rate: rate))
        }
        right = left
        if let c = a["compressor"] as? Obj { dynamics = try StudioCompressor(c, rate: rate) }
    }
    // Process one channel at a time for cache locality and no per-frame
    // allocation. Width is applied after linked dynamics.
    mutating func process(_ pcm: inout StudioPCM, key: StudioPCM? = nil) throws {
        let n = pcm.count
        for j in left.indices {
            var l = left[j]
            var r = right[j]
            for i in 0..<n {
                pcm.left[i] = Float(l.process(Double(pcm.left[i])))
                pcm.right[i] = Float(r.process(Double(pcm.right[i])))
            }
            left[j] = l
            right[j] = r
        }
        if let key, key.count != n || key.rate != pcm.rate || key.channels != 2 {
            throw Problem("mix_detector", "Key alignment differs.")
        }
        let shape = drive
        let wet = blend
        var prevL = 0.0
        var prevR = 0.0
        func color(_ value: Double, _ prev: inout Double) -> Double {
            if wet == 0 { return value }
            // Two samples per input interval, averaged before downsampling.
            let colored = (tanh((prev + value) * 0.5 * shape) + tanh(value * shape)) / (2 * shape)
            prev = value
            return value + (colored - value) * wet
        }
        for i in 0..<n {
            let l = Double(pcm.left[i])
            let r = Double(pcm.right[i])
            let peak = key.map { Double(max(abs($0.left[i]), abs($0.right[i]))) } ?? max(abs(l), abs(r))
            let factor = gain * (dynamics?.step(peak) ?? 1)
            let m = (l + r) * 0.5
            let s = (l - r) * 0.5 * width
            let outputL = color((m + s) * factor, &prevL)
            let outputR = color((m - s) * factor, &prevR)
            guard outputL.isFinite, outputR.isFinite, max(abs(outputL), abs(outputR)) < 1024 else {
                throw Problem("mix_overflow", "Excessive gain in processing chain. Reduce EQ, gain or makeup.")
            }
            pcm.left[i] = Float(outputL)
            pcm.right[i] = Float(outputR)
        }
    }
}

enum StudioMaster {
    // One-millisecond linked peak bins with four milliseconds of anticipation.
    // Both ends of the gain ramp are constrained by the current bin. A final
    // uniform trim covers inter-sample peaks measured after limiting.
    static func finish(_ audio: inout StudioPCM, _ a: Obj) throws -> (StudioMeasurement, Obj) {
        var strip = try StudioStrip(a, rate: audio.rate)
        try strip.process(&audio)
        let before = try StudioMeasurement(audio)
        let ceiling = try studioValue(a, "ceilingDbTP", -12 ... -0.1, -1)
        let requested = a.number("targetLUFS")
        if let requested, !(-36 ... -7).contains(requested) { throw Problem("mix_target", "Choose −36 to −7 LUFS.") }
        let boost = try studioValue(a, "maxBoostDb", 0...18, 6)
        let reduction = try studioValue(a, "maxReductionDb", 0...9, requested == nil ? 0 : 3)
        let peakLimit = ceiling - 0.025
        let headroom = peakLimit - studioDb(before.truePeak)
        let need: Double
        if let target = requested, let current = before.lufs { need = target - current } else { need = 0 }
        let gain = min(need, boost, headroom + reduction)
        let linear = studioAmplitude(gain)
        let cap = studioAmplitude(peakLimit)
        let n = audio.count
        let block = Int((Double(audio.rate) * 0.001).rounded())
        let bins = (n + block - 1) / block
        var allowed = [Double](repeating: 1, count: bins + 5)
        if gain > headroom {
            for k in 0..<bins {
                var p: Float = 0
                for i in k * block..<min(n, (k + 1) * block) {
                    p = max(p, abs(audio.left[i]), abs(audio.right[i]))
                }
                if Double(p) * linear > cap { allowed[k] = cap / (Double(p) * linear) }
            }
        }
        var last = allowed[0]
        var minimum = last
        let recovery = 1 - exp(-Double(block) / (0.095 * Double(audio.rate)))
        var limited = 0
        for k in 0..<bins {
            var next = min(allowed[k], allowed[k + 1])
            for d in 2...5 {
                next = min(next, allowed[k + d] + (1 - allowed[k + d]) * Double(d - 1) / 5)
            }
            next = min(next, last + (1 - last) * recovery)
            minimum = min(minimum, next)
            if next < 0.98855 { limited += 1 }
            let start = k * block
            for i in start..<min(n, start + block) {
                let amount = linear * (last + (next - last) * Double(i - start) / Double(block))
                audio.left[i] *= Float(amount)
                audio.right[i] *= Float(amount)
            }
            last = next
        }
        var after = try StudioMeasurement(audio)
        let trim = min(0, peakLimit - studioDb(after.truePeak))
        if trim < 0 {
            let amp = Float(studioAmplitude(trim))
            for i in 0..<n {
                audio.left[i] *= amp
                audio.right[i] *= amp
            }
            after = try StudioMeasurement(audio)
        }
        guard after.fullScale == 0, studioDb(after.truePeak) <= ceiling else {
            throw Problem("mix_ceiling", "The final true-peak check failed.")
        }
        let hit: Bool? = requested.map { target in after.lufs.map { abs($0 - target) <= 0.5 } ?? false }
        let details = compact([
            "input": before.item, "compressor": strip.dynamics?.report, "targetLUFS": requested, "withinHalfLU": hit,
            "gainDb": studioRound(gain, 1000), "maxBoostDb": boost, "maxReductionDb": reduction,
            "ceilingDbTP": ceiling,
            "limiterReductionDb": studioRound(-studioDb(minimum), 1000), "finalTrimDb": studioRound(trim, 1000),
            "limitedPercent": studioRound(100 * Double(limited) / Double(bins)),
            "policy":
                "Linked look-ahead sample limiter, 4x true-peak estimate and final linked trim. Peak safety takes priority over loudness.",
        ])
        return (after, details)
    }
}
