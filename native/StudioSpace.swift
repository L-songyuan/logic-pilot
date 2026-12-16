import Foundation

extension StudioPCM {
    static func blank(_ frames: Int, rate: Int) -> StudioPCM {
        StudioPCM(rate: rate, left: [Float](repeating: 0, count: frames), right: [Float](repeating: 0, count: frames))
    }
    mutating func add(_ source: StudioPCM, gain: Float = 1) {
        for i in 0..<min(count, source.count) {
            left[i] += gain * source.left[i]
            right[i] += gain * source.right[i]
        }
    }
    func window(_ start: Int, _ n: Int) -> StudioPCM {
        StudioPCM(rate: rate, left: Array(left[start..<(start + n)]), right: Array(right[start..<(start + n)]))
    }
}

/// Stereo wet returns are printed separately for interchange. The reverb
/// uses parallel low-pass feedback combs and true all-pass diffusers.
enum StudioSpace {
    static func reverb(_ bus: inout StudioPCM, _ args: Obj) throws -> Obj {
        let rate = Double(bus.rate)
        let n = bus.count
        let decay = try studioValue(args, "decaySeconds", 0.15...8, 1.65)
        let damping = try studioValue(args, "damping", 0.05...0.92, 0.48)
        let delay = try studioValue(args, "preDelayMs", 0...180, 22)
        let shift = Int((delay * rate / 1000).rounded())
        let highpass = try studioValue(args, "reverbLowCutHz", 20...1500, 150)
        var filter = try StudioStrip(["highPassHz": highpass], rate: bus.rate)
        try filter.process(&bus)
        let lengths = [0.02619, 0.02911, 0.03193, 0.03583, 0.03833, 0.04111]
        var leftReturn = [Float]()
        for channel in 0..<2 {
            var feed = [Double](repeating: 0, count: n)
            for i in shift..<max(shift, n) {
                let a = Double(bus.left[i - shift])
                let b = Double(bus.right[i - shift])
                feed[i] = (channel == 0 ? 0.79 * a + 0.21 * b : 0.21 * a + 0.79 * b)
            }
            var sum = [Float](repeating: 0, count: n)
            for (j, time) in lengths.enumerated() {
                let length = max(
                    1, Int((rate * (time + Double(channel) * (0.00061 + 0.00012 * Double(j)))).rounded()) | 1)
                let feedback = pow(10, -3 * Double(length) / (decay * rate))
                var line = [Double](repeating: 0, count: length)
                var head = 0
                var last = 0.0
                for i in 0..<n {
                    let y = line[head]
                    last = (1 - damping) * y + damping * last
                    line[head] = feed[i] + last * feedback
                    head += 1
                    if head == length { head = 0 }
                    sum[i] += Float(y * 0.245)
                }
            }
            for time in [0.00937, 0.00541, 0.00223] {
                let length = Int((rate * (time + Double(channel) * 0.00043)).rounded()) | 1
                var line = [Float](repeating: 0, count: length)
                var head = 0
                for i in 0..<n {
                    let y = line[head] - sum[i] * 0.56
                    line[head] = sum[i] + y * 0.56
                    sum[i] = y
                    head += 1
                    if head == length { head = 0 }
                }
            }
            // Keep both inputs intact until the two decorrelated returns exist.
            if channel == 0 { leftReturn = sum } else { bus.right = sum }
        }
        bus.left = leftReturn
        return ["decaySeconds": decay, "preDelayMs": delay, "damping": damping, "lowCutHz": highpass]
    }

    static func echo(_ bus: inout StudioPCM, _ args: Obj, tempo: Double?) throws -> Obj {
        let feedback = try studioValue(args, "feedback", 0...0.85, 0.28)
        let delay: Double
        if args["delayBeats"] != nil {
            guard let tempo, (20...320).contains(tempo), args["delayMs"] == nil else {
                throw Problem(
                    "delay_tempo",
                    "Use an arrangement tempo or explicit bpm for beat-synced echo. Do not combine delayBeats and delayMs."
                )
            }
            delay = try studioValue(args, "delayBeats", 0.0625...4, 0.75) * 60000 / tempo
        } else {
            delay = try studioValue(args, "delayMs", 10...3000, 320)
        }
        let cutoff = try studioValue(
            args, "delayLowPassHz", 300...min(18000, Double(bus.rate) * 0.49), min(5300, Double(bus.rate) * 0.42))
        let strength = 1 - exp(-2 * Double.pi * cutoff / Double(bus.rate))
        let n = Int((delay * Double(bus.rate) / 1000).rounded())
        var l = [Double](repeating: 0, count: n)
        var r = l
        var head = 0
        var ll = 0.0
        var rr = 0.0
        for i in 0..<bus.count {
            ll += strength * (l[head] - ll)
            rr += strength * (r[head] - rr)
            l[head] = Double(bus.left[i]) + feedback * rr
            r[head] = Double(bus.right[i]) + feedback * ll
            bus.left[i] = Float(ll)
            bus.right[i] = Float(rr)
            head += 1
            if head == n { head = 0 }
        }
        return ["feedback": feedback, "delayMs": studioRound(delay), "lowPassHz": cutoff, "crossFeedback": true]
    }
}
