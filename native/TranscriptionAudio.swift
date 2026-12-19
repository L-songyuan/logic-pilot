import AVFoundation
import Accelerate
import Foundation

/// Offline comparison of two declared excerpts. A single translation and a
/// single loudness adjustment preserve local timing, silence and level moves.
enum TranscriptionAudio {
    private static func number(_ a: Obj, _ key: String, _ range: ClosedRange<Double>, _ fallback: Double? = nil)
        throws -> Double
    {
        if a[key] == nil, let fallback { return fallback }
        guard let n = a[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), range.contains(n.doubleValue)
        else { throw Problem("comparison_range", "Check " + key + " and the available audio range.") }
        return n.doubleValue
    }

    private struct Source {
        let url: URL, start: Double, rate: Int, channels: Int, frames: Int, first: Int
        let file: AVAudioFile
        let size: Int, modified: Date
        init(_ path: String, start: Double, seconds: Double) throws {
            url = try fileURL(path, suffixes: audioSuffixes)
            let info = try url.resourceValues(forKeys: [
                .isRegularFileKey, .fileSizeKey, .contentModificationDateKey, .volumeIsLocalKey,
            ])
            guard info.isRegularFile == true, info.volumeIsLocal == true,
                let bytes = info.fileSize, bytes > 0, let date = info.contentModificationDate
            else { throw Problem("comparison_file", "Use a readable local audio file.") }
            size = bytes
            modified = date
            file = try AVAudioFile(forReading: url, commonFormat: .pcmFormatFloat32, interleaved: false)
            let format = file.processingFormat
            guard (1...2).contains(format.channelCount), (8000...192000).contains(format.sampleRate),
                format.sampleRate.rounded() == format.sampleRate
            else {
                throw Problem("comparison_format", "Use mono or stereo audio at 8–192 kHz.")
            }
            rate = Int(format.sampleRate)
            channels = Int(format.channelCount)
            first = Int((start * format.sampleRate).rounded())
            self.start = Double(first) / format.sampleRate
            frames = Int((seconds * format.sampleRate).rounded())
            guard first + frames <= file.length else {
                throw Problem("comparison_range", "The complete requested interval must exist in both files.")
            }
        }
        func read(_ offset: Int, _ n: Int) throws -> StudioPCM {
            guard offset >= 0, n > 0, offset + n <= frames,
                let block = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(n))
            else { throw Problem("comparison_range", "Cannot allocate the requested audio block.") }
            if file.framePosition != first + offset { file.framePosition = AVAudioFramePosition(first + offset) }
            try file.read(into: block, frameCount: AVAudioFrameCount(n))
            guard Int(block.frameLength) == n, let planes = block.floatChannelData else {
                throw Problem("comparison_range", "The decoded excerpt ended early.")
            }
            func channel(_ i: Int) throws -> [Float] {
                let samples = UnsafeBufferPointer(start: planes[i], count: n)
                guard samples.allSatisfy({ $0.isFinite && abs($0) <= 128 }) else {
                    throw Problem("invalid_audio", "Check nonfinite or out-of-range audio samples.")
                }
                return Array(samples)
            }
            return try StudioPCM(rate: rate, left: channel(0), right: channels == 2 ? channel(1) : [])
        }
        func check() throws {
            let current = try URL(fileURLWithPath: url.path).resourceValues(forKeys: [
                .fileSizeKey, .contentModificationDateKey,
            ])
            guard current.fileSize == size, current.contentModificationDate == modified else {
                throw Problem("comparison_changed", "An input changed during comparison.")
            }
        }
    }

    private struct Alignment {
        var lag = 0, anchors = 0
        var confidence = 0.0
        var searchedMs = 0.0
        var reason = "insufficient_unique_anchors"
    }

    // Compare corresponding channels, not L+R, so an anti-phase recording
    // still has usable timing. Sample the reference on the candidate clock.
    private static func anchor(_ a: StudioPCM, _ b: StudioPCM, limit: Int) -> (Int, Double)? {
        let ratio = Double(a.rate) / Double(b.rate)
        let span = min(b.count, Int(Double(a.count - 1) / ratio)) - 2 * limit
        guard span >= 128 else { return nil }
        let n = min(320, span)
        var indices = [Int]()
        var x = [Double]()
        var y = [Double]()
        for i in 0..<n {
            let jitter = (Double(i) * 0.61803398875).truncatingRemainder(dividingBy: 1)
            let t = limit + Int((Double(i) + jitter) * Double(span) / Double(n))
            let p = Double(t) * ratio
            let j = Int(p)
            let f = p - Double(j)
            indices.append(t)
            x.append(Double(a.left[j]) * (1 - f) + Double(a.left[j + 1]) * f)
            y.append(Double(a.right[j]) * (1 - f) + Double(a.right[j + 1]) * f)
        }
        let mx = x.reduce(0, +) / Double(n)
        let my = y.reduce(0, +) / Double(n)
        var aa = 0.0
        for i in 0..<n {
            x[i] -= mx
            y[i] -= my
            aa += x[i] * x[i] + y[i] * y[i]
        }
        guard aa > Double(n) * 1e-10 else { return nil }
        var scores = [Double](repeating: 0, count: 2 * limit + 1)
        var best = 0
        for k in scores.indices {
            var l = 0.0
            var r = 0.0
            var bb = 0.0
            var ab = 0.0
            for i in 0..<n {
                let j = indices[i] + k - limit
                let u = Double(b.left[j])
                let v = Double(b.right[j])
                l += u
                r += v
                bb += u * u + v * v
                ab += u * x[i] + v * y[i]
            }
            bb -= (l * l + r * r) / Double(n)
            if bb > Double(n) * 1e-10 { scores[k] = ab / sqrt(aa * bb) }
            if scores[k] > scores[best] { best = k }
        }
        guard scores[best] >= 0.68 else { return nil }
        for k in scores.indices where abs(k - best) > 1 && scores[k] > scores[best] - 0.045 {
            if (k == 0 || scores[k] >= scores[k - 1]) && (k == 2 * limit || scores[k] >= scores[k + 1]) { return nil }
        }
        // Recheck the selected lag on an independent, denser sample grid.
        // A coincident attack on a few search points cannot set the offset.
        let lag = best - limit
        var left = 0.0
        var right = 0.0
        var otherLeft = 0.0
        var otherRight = 0.0
        var u2 = 0.0
        var v2 = 0.0
        var dot = 0.0
        let m = min(span, 2048)
        for i in 0..<m {
            let t = limit + (i * span) / m
            let p = Double(t) * ratio
            let j = Int(p)
            let f = p - Double(j)
            let u = Double(a.left[j]) * (1 - f) + Double(a.left[j + 1]) * f
            let v = Double(a.right[j]) * (1 - f) + Double(a.right[j + 1]) * f
            let c = Double(b.left[t + lag])
            let d = Double(b.right[t + lag])
            left += u
            right += v
            otherLeft += c
            otherRight += d
            u2 += u * u + v * v
            v2 += c * c + d * d
            dot += u * c + v * d
        }
        u2 -= (left * left + right * right) / Double(m)
        v2 -= (otherLeft * otherLeft + otherRight * otherRight) / Double(m)
        dot -= (left * otherLeft + right * otherRight) / Double(m)
        guard min(u2, v2) > Double(m) * 1e-10 else { return nil }
        let confidence = min(1, min(scores[best], dot / sqrt(u2 * v2)))
        guard confidence >= 0.68, abs(lag) < limit || confidence >= 0.96 else { return nil }
        return (lag, confidence)
    }

    private static func alignment(_ a: Source, _ b: Source, _ seconds: Double, _ ms: Double) throws -> Alignment {
        guard ms > 0 else { return Alignment(reason: "disabled") }
        let sections = seconds >= 1 ? 5 : 3
        let length = min(0.8, seconds / Double(sections))
        let limit = Int(min(ms / 1000, length * 0.32) * Double(b.rate))
        guard limit > 0 else { return Alignment(reason: "below_sample_resolution") }
        var anchors = [(Int, Double)]()
        for i in 0..<sections {
            let t = (seconds - length) * Double(i) / Double(sections - 1)
            func window(_ source: Source) throws -> StudioPCM {
                let start = Int((t * Double(source.rate)).rounded())
                return try source.read(start, min(source.frames - start, Int(length * Double(source.rate)))).stereo()
            }
            if let hit = try anchor(window(a), window(b), limit: limit) { anchors.append(hit) }
        }
        var result = Alignment(anchors: anchors.count, searchedMs: 1000 * Double(limit) / Double(b.rate))
        guard anchors.count >= 2 else { return result }
        let lag = anchors.map { $0.0 }.sorted()[anchors.count / 2]
        guard anchors.allSatisfy({ abs($0.0 - lag) <= max(1, b.rate / 12000) }) else {
            result.reason = "inconsistent_lags"
            return result
        }
        result.lag = lag
        result.reason = "consistent_channel_correlation"
        result.confidence = anchors.map { $0.1 }.min() ?? 0
        return result
    }

    // Keep only local features and a short PCM block in memory. The dB
    // thresholds below describe measured differences, never preference.
    private struct Frame {
        var bands = [Double](repeating: 0, count: 31)
        var channelBalance = [Double](repeating: 0, count: 31)
        var lowMoment = 0.0, spectralPower = 0.0
        var envelope = [Double]()
        var power = 0.0, low = 0.0, side = 0.0, balance = 0.0, correlation = 0.0, lowSide = 0.0, peak = 0.0
    }

    // One complex FFT of L+iR. Resolve paired bins back to channel power
    // before assigning energy to adjacent one-third-octave centres.
    private final class Spectrum {
        let setup: FFTSetupD, order: vDSP_Length, n: Int, window: [Double], norm: Double
        let bands: [(Int, Double, Double)]
        var real: [Double], imag: [Double]
        init(rate: Int, hop: Int, top: Double) throws {
            let bits = Int(ceil(log2(Double(2 * hop))))
            let count = 1 << bits
            guard let plan = vDSP_create_fftsetupD(vDSP_Length(bits), FFTRadix(kFFTRadix2))
            else { throw Problem("comparison_fft", "Unable to allocate a spectral analysis plan.") }
            setup = plan
            order = vDSP_Length(bits)
            n = count
            real = Array(repeating: 0, count: count)
            imag = real
            window = (0..<(2 * hop)).map { 0.5 - 0.5 * cos(Double.pi * Double($0) / Double(hop)) }
            norm = 0.5 / (Double(count) * window.reduce(0) { $0 + $1 * $1 })
            let unit = Double(rate) / Double(count)
            bands = (0..<min(count / 2, Int(ceil(top / unit)))).map { k in
                let hz = Double(k) * unit
                if hz < 20 { return (-1, 0.0, 0.0) }
                let slot = min(29.999, 3 * log2(hz / 20))
                return (Int(slot), slot - Double(Int(slot)), hz)
            }
        }
        deinit { vDSP_destroy_fftsetupD(setup) }
        func fill(_ f: inout Frame, _ pcm: StudioPCM, center: Int) {
            let start = center - window.count / 2
            for i in 0..<n {
                let j = start + i
                if i < window.count && j >= 0 && j < pcm.count {
                    real[i] = Double(pcm.left[j]) * window[i]
                    imag[i] = Double(pcm.right[j]) * window[i]
                } else {
                    real[i] = 0
                    imag[i] = 0
                }
            }
            real.withUnsafeMutableBufferPointer { r in
                imag.withUnsafeMutableBufferPointer { m in
                    var z = DSPDoubleSplitComplex(realp: r.baseAddress!, imagp: m.baseAddress!)
                    vDSP_fft_zipD(setup, &z, 1, order, FFTDirection(FFT_FORWARD))
                }
            }
            var side = 0.0
            for k in bands.indices {
                let (i, mix, hz) = bands[k]
                if i < 0 { continue }
                let a = real[k]
                let b = imag[k]
                let c = real[n - k]
                let d = imag[n - k]
                let power = (a * a + b * b + c * c + d * d) * norm
                f.bands[i] += power * (1 - mix)
                f.bands[i + 1] += power * mix
                let signedPower = 2 * (b * d - a * c) * norm
                f.channelBalance[i] += signedPower * (1 - mix)
                f.channelBalance[i + 1] += signedPower * mix
                if hz < 160 {
                    f.lowMoment += hz * power
                    let cross = ((a + c) * (b + d) + (b - d) * (c - a)) * norm
                    side += max(0, (power - cross) / 2)
                    f.low += power
                }
            }
            f.lowSide = side / max(1e-18, f.low)
            f.lowMoment /= max(1e-18, f.low)
            for i in f.bands.indices { f.channelBalance[i] /= max(1e-18, f.bands[i]) }
        }
    }

    private struct Analysis {
        var frames = [Frame]()
        var rms = 0.0, peak = 0.0
        var lufs: Double?
        var crest: Double { studioDb(peak / rms) }
        var summary: Obj {
            compact([
                "integratedLUFS": lufs, "samplePeakDbFS": roundedDB(peak), "rmsDbFS": roundedDB(rms),
                "crestDb": studioRound(crest),
            ])
        }

        init(_ source: Source, offset: Int, length: Int, steps: Int, top: Double, gainDb: Double) throws {
            let rate = source.rate
            let gain = studioAmplitude(gainDb)
            let gain2 = gain * gain
            let hop = Int((Double(rate) / 20).rounded())
            let fft = try Spectrum(rate: rate, hop: hop, top: top)
            let bin = Int((Double(rate) / 10).rounded())
            var bins = [Double](repeating: 0, count: length / bin + 1)
            var empty = [Double]()
            var meters = [Meter(rate: Double(rate)), Meter(rate: Double(rate))]
            func position(_ step: Int) -> Int {
                step == steps ? length : Int((Double(rate) * Double(step) / 20).rounded())
            }
            for first in stride(from: 0, to: steps, by: 160) {
                let last = min(steps, first + 160)
                let left = position(first)
                let right = position(last)
                let begin = max(0, left - hop)
                let end = min(length, right + hop)
                let pcm = try source.read(offset + begin, end - begin).stereo()
                for c in 0...1 {
                    let data = c == 0 ? pcm.left : pcm.right
                    try data.withUnsafeBufferPointer { p in
                        let slice = UnsafeBufferPointer(rebasing: p[(left - begin)..<(right - begin)])
                        try meters[c].update(
                            slice, offset: left, rate: Double(rate), hop: bin, power: &bins,
                            envelope: &empty, total: length, oversample: false)
                    }
                }
                for i in first..<last {
                    let lo = position(i) - begin
                    let hi = position(i + 1) - begin
                    var frame = Frame()
                    var l = 0.0
                    var r = 0.0
                    var lr = 0.0
                    for sub in 0..<5 {
                        let p = lo + (hi - lo) * sub / 5
                        let q = lo + (hi - lo) * (sub + 1) / 5
                        var power = 0.0
                        for j in p..<q {
                            let x = Double(pcm.left[j])
                            let y = Double(pcm.right[j])
                            l += x * x
                            r += y * y
                            lr += x * y
                            power += x * x + y * y
                            frame.peak = max(frame.peak, max(abs(x), abs(y)))
                        }
                        frame.envelope.append(gain2 * power / (2 * Double(q - p)))
                    }
                    let sum = max(l + r, 1e-20)
                    frame.power = gain2 * sum / (2 * Double(hi - lo))
                    frame.peak *= gain
                    frame.balance = (r - l) / sum
                    frame.side = max(0, (sum - 2 * lr) / (2 * sum))
                    frame.correlation = lr / max(1e-20, sqrt(l * r))
                    fft.fill(&frame, pcm, center: (lo + hi) / 2)
                    frame.low *= gain2
                    let energy = max(1e-20, frame.bands.reduce(0, +))
                    frame.spectralPower = energy * gain2
                    frame.bands = frame.bands.map { $0 / energy }
                    frames.append(frame)
                }
            }
            rms = gain * sqrt((meters[0].square + meters[1].square) / (2 * Double(length)))
            peak = gain * max(meters[0].peak, meters[1].peak)
            lufs = loudness(bins.map { $0 * gain2 }, hop: bin, total: length)
            let acPower = meters.reduce(0.0) { $0 + max(0, $1.square - $1.sum * $1.sum / Double(length)) }
            guard acPower > Double(length) * 2e-14, rms > 1e-7,
                frames.contains(where: { $0.bands.reduce(0, +) > 0.5 })
            else {
                throw Problem("comparison_silent", "A comparison input is silent or below the measurement floor.")
            }
        }
    }

    private struct Gap {
        let at: Double, end: Double, loss: Double
        let code: String
        let delta: Double
    }
    private struct Metric {
        var rows = [Gap]()
        mutating func add(_ at: Double, _ end: Double, _ loss: Double, _ code: String, _ delta: Double) {
            rows.append(Gap(at: at, end: end, loss: min(100, max(0, loss)), code: code, delta: delta))
        }
        var mean: Double { rows.reduce(0) { $0 + $1.loss } / Double(max(1, rows.count)) }
        func item(_ trust: Double, _ details: Obj) -> Obj {
            let sorted = rows.map { $0.loss }.sorted()
            let tail = sorted[Int(Double(sorted.count - 1) * 0.9)]
            let loss = 0.75 * mean + 0.25 * tail
            return [
                "score": studioRound(100 - loss, 10), "confidence": studioRound(min(1, trust)),
                "details": details.merging([
                    "windows": rows.count, "meanDifference": studioRound(mean),
                    "p90Difference": studioRound(tail),
                ]) { a, _ in a },
            ]
        }
        func issues(_ dimension: String) -> [Obj] {
            var found = [Gap]()
            for gap in rows.sorted(by: { $0.loss == $1.loss ? $0.at < $1.at : $0.loss > $1.loss })
            where gap.loss >= 20 {
                guard found.count < 4 else { break }
                if found.contains(where: { abs($0.at - gap.at) < 0.35 }) { continue }
                found.append(gap)
            }
            return found.map { g in
                [
                    "dimension": dimension, "at": studioRound(g.at, 10000), "end": studioRound(g.end, 10000),
                    "severity": studioRound(g.loss, 10), "code": g.code, "delta": studioRound(g.delta, 1000),
                ]
            }
        }
    }

    private static func db(_ power: Double, _ floor: Double) -> Double { 10 * log10(max(power, floor)) }

    private static func metrics(
        _ a: Analysis, _ b: Analysis, start: Double, seconds: Double, stereo: Bool,
        alignment: Alignment
    ) -> Obj {
        let n = a.frames.count
        let useLUFS = a.lufs != nil && b.lufs != nil
        let rawDelta = useLUFS ? b.lufs! - a.lufs! : studioDb(b.rms / a.rms)
        let level = studioAmplitude(-rawDelta)
        let power = level * level
        let floor = max(a.rms * a.rms, b.rms * b.rms * power) * 1e-6
        let active = floor * 100
        let crestDelta = b.crest - a.crest
        let peakDelta = studioDb(b.peak / a.peak)
        var timbre = Metric()
        var dynamics = Metric()
        var bass = Metric()
        var space = Metric()
        var master = Metric()
        var width = 0.0
        var pan = 0.0
        var bandPan = 0.0
        var lowLevelA = 0.0
        var lowLevelB = 0.0
        var lowMotion = 0.0
        var peakShape = 0.0
        var correlation = 0.0
        var envError = 0.0
        var modError = 0.0
        var bassError = 0.0
        var previous: (Double, Double)?
        var previousBass: (Double, Double)?
        var spectralMotion = 0.0
        var activity = 0
        var timeline = [Obj]()
        let group = max(1, (n + 31) / 32)
        var sectionStart = start
        var sectionA = 0.0
        var sectionB = 0.0
        var sectionCount = 0
        var sectionLoss = [Double](repeating: 0, count: 5)
        var counts = [Int](repeating: 0, count: 5)
        func record(_ j: Int, _ loss: Double) {
            sectionLoss[j] += min(100, loss)
            counts[j] += 1
        }
        let names = ["timbre", "dynamics", "bass", "space", "master"]
        for i in 0..<n {
            let f = a.frames[i]
            let g = b.frames[i]
            let at = start + Double(i) * 0.05
            let end = start + (i == n - 1 ? seconds : Double(i + 1) * 0.05)
            let pa = f.power
            let pb = g.power * power
            let delta = db(pb, floor) - db(pa, floor)
            lowLevelA += f.low
            lowLevelB += g.low
            sectionA += f.power
            sectionB += g.power
            sectionCount += 1
            if max(pa, pb) >= active {
                activity += 1
                let both = min(pa, pb) >= active
                if both {
                    // Hellinger distance between short-time spectra. Also
                    // compare the direction of changes between successive frames.
                    var shape = 0.0
                    var motion = 0.0
                    for k in f.bands.indices {
                        let x = sqrt(f.bands[k])
                        let y = sqrt(g.bands[k])
                        shape += (x - y) * (x - y)
                        if i > 0 {
                            let d = (x - sqrt(a.frames[i - 1].bands[k])) - (y - sqrt(b.frames[i - 1].bands[k]))
                            motion += d * d
                        }
                    }
                    let distance = sqrt(shape / 2)
                    let movement = min(1, sqrt(motion / 2))
                    let loss = 100 * min(1, 1.3 * distance + 0.45 * movement)
                    spectralMotion += movement
                    timbre.add(at, end, loss, "spectral_shape", distance)
                    record(0, loss)
                    if stereo {
                        let dw = g.side - f.side
                        let dp = g.balance - f.balance
                        let dr = g.correlation - f.correlation
                        let lowPhase = min(f.low, g.low * power) > active ? abs(f.lowSide - g.lowSide) : 0
                        var image = 0.0
                        for j in f.bands.indices {
                            image += min(f.bands[j], g.bands[j]) * abs(g.channelBalance[j] - f.channelBalance[j])
                        }
                        bandPan += image
                        let diff =
                            100 * (abs(dw) * 0.95 + abs(dp) * 0.35 + abs(dr) * 0.28 + lowPhase * 0.35 + image * 0.45)
                        width += abs(dw)
                        pan += abs(dp)
                        correlation += abs(dr)
                        if image > max(abs(dp), abs(dw) + abs(dr) * 0.25) {
                            space.add(at, end, diff, "band_balance", image)
                        } else if abs(dp) > abs(dw) + abs(dr) * 0.25 {
                            space.add(at, end, diff, "channel_balance", dp)
                        } else {
                            space.add(at, end, diff, "stereo_width", dw)
                        }
                        record(3, diff)
                    }
                }
                var err = 0.0
                var mod = 0.0
                for j in 0..<5 {
                    let x = db(f.envelope[j], floor)
                    let y = db(g.envelope[j] * power, floor)
                    err += min(24, abs(x - y)) / 5
                    if let p = previous { mod += min(24, abs((x - p.0) - (y - p.1))) / 5 }
                    previous = (x, y)
                }
                envError += err
                modError += mod
                let localCrest = both ? abs(studioDb(g.peak / f.peak) - db(g.power, 0) + db(f.power, 0)) : 0
                peakShape += localCrest
                let dynamicLoss = err * 6 + mod * 8 + localCrest * 4
                dynamics.add(at, end, dynamicLoss, both ? "envelope_db" : "activity_gap_db", delta)
                record(1, dynamicLoss)
                let lowA = f.low
                let lowB = g.low * power
                if max(lowA, lowB) >= max(active, 0.003 * max(pa, pb)) {
                    let x = db(lowA, floor)
                    let y = db(lowB, floor)
                    var onset = 0.0
                    if let p = previousBass {
                        onset = abs(max(0, x - p.0) - max(0, y - p.1))
                    }
                    let moment = min(lowA, lowB) > active ? g.lowMoment - f.lowMoment : 0
                    let lowLoss = abs(y - x) * 6 + onset * 4 + abs(moment) * 0.95
                    bassError += abs(y - x)
                    lowMotion += abs(moment)
                    if abs(moment) > abs(y - x) * 6 + onset * 4 {
                        bass.add(at, end, lowLoss, "low_centroid_hz", moment)
                    } else {
                        bass.add(at, end, lowLoss, "low_energy_db", y - x)
                    }
                    record(2, lowLoss)
                }
                previousBass = (db(lowA, floor), db(lowB, floor))
                let localRaw = db(g.power, floor / power) - db(f.power, floor)
                let loss = abs(localRaw) * 5 + abs(crestDelta) * 3 + abs(peakDelta) * 1.5 + abs(rawDelta) * 2
                master.add(at, end, loss, "level_db", localRaw)
                record(4, loss)
            } else {
                previous = nil
                previousBass = nil
            }
            if (i + 1) % group == 0 || i == n - 1 {
                var point: Obj = ["at": studioRound(sectionStart, 10000), "end": studioRound(end, 10000)]
                if max(sectionA, sectionB * power) > floor * Double(sectionCount) {
                    point["levelDeltaDb"] = studioRound(db(sectionB, floor / power) - db(sectionA, floor))
                }
                for j in names.indices where counts[j] > 0 {
                    point[names[j]] = studioRound(100 - sectionLoss[j] / Double(counts[j]), 10)
                }
                timeline.append(point)
                sectionStart = end
                sectionA = 0
                sectionB = 0
                sectionCount = 0
                sectionLoss = [Double](repeating: 0, count: 5)
                counts = [Int](repeating: 0, count: 5)
            }
        }
        let trust = alignment.confidence > 0 ? 0.75 + 0.25 * alignment.confidence : 0.65
        let duration = min(1, sqrt(Double(activity) / 20))
        var metrics = Obj()
        var issues = [Obj]()
        var unavailable = [Obj]()
        func add(_ i: Int, _ metric: Metric, _ confidence: Double, _ details: Obj, _ minRows: Int = 2) {
            guard metric.rows.count >= minRows else {
                unavailable.append(["dimension": names[i], "reason": "insufficient_active_windows"])
                return
            }
            // Bass can be intermittent by design. Count the seconds of low
            // evidence directly, independent of how much the other parts play.
            let coverage = min(1, Double(metric.rows.count) / Double(max(1, activity)))
            let support = i == 2 ? min(1, sqrt(Double(metric.rows.count) / 20)) : duration * sqrt(coverage)
            metrics[names[i]] = metric.item(support * confidence, details)
            issues += metric.issues(names[i])
        }
        let count = Double(max(1, activity))
        add(
            0, timbre, trust,
            ["meanSpectralMotionDifference": studioRound(spectralMotion / Double(max(1, timbre.rows.count)), 1000)])
        add(
            1, dynamics, trust,
            [
                "envelopeMAEDb": studioRound(envError / count), "modulationMAEDb": studioRound(modError / count),
                "localCrestMAEDb": studioRound(peakShape / count),
            ])
        let ratioA = lowLevelA / a.frames.reduce(0.0) { $0 + $1.spectralPower }
        let ratioB = lowLevelB / b.frames.reduce(0.0) { $0 + $1.spectralPower }
        var lowDetails: Obj = [
            "rangeHz": [20, 160], "referenceFraction": studioRound(ratioA, 1_000_000),
            "candidateFraction": studioRound(ratioB, 1_000_000),
        ]
        if bass.rows.isEmpty && max(ratioA, ratioB) < 0.003 && activity >= 2 {
            // Compare the absence of material low energy, without inferring
            // anything about kicks or bass articulation from empty bins.
            lowDetails["evidence"] = "both_below_threshold"
            lowDetails["thresholdFraction"] = 0.003
            let margin = 1 - max(ratioA, ratioB) / 0.003
            metrics["bass"] =
                [
                    "score": studioRound(100 - abs(ratioA - ratioB) * 1000, 10),
                    "confidence": studioRound(0.85 * duration * margin), "details": lowDetails,
                ] as Obj
        } else {
            let windows = Double(max(1, bass.rows.count))
            lowDetails["meanAbsoluteDeltaDb"] = studioRound(bassError / windows)
            lowDetails["meanCentroidErrorHz"] = studioRound(lowMotion / windows)
            add(2, bass, trust, lowDetails)
        }
        if stereo {
            let c = Double(max(1, space.rows.count))
            add(
                3, space, trust,
                [
                    "meanSideRatioError": studioRound(width / c, 1000),
                    "meanBalanceError": studioRound(pan / c, 1000),
                    "meanBandBalanceError": studioRound(bandPan / c, 1000),
                    "meanCorrelationError": studioRound(correlation / c, 1000),
                ])
        } else {
            unavailable.append(["dimension": "space", "reason": "mono_reference"])
        }
        add(
            4, master, useLUFS ? 1 : 0.5,
            [
                "levelDeltaDb": studioRound(rawDelta), "peakDeltaDb": studioRound(peakDelta),
                "crestDeltaDb": studioRound(crestDelta),
            ])
        return [
            "metrics": metrics,
            "issues": issues.sorted { ($0.number("severity") ?? 0) > ($1.number("severity") ?? 0) },
            "unavailable": unavailable, "timeline": timeline,
            "measurements": [
                "reference": a.summary, "candidate": b.summary, "levelDeltaDb": studioRound(rawDelta),
                "matchCandidateDb": studioRound(-rawDelta), "matching": useLUFS ? "integrated_lufs" : "rms_fallback",
            ] as Obj,
        ]
    }

    static func compare(_ a: Obj) throws -> Obj {
        let seconds = try number(a, "seconds", 0.25...600)
        let limit = try number(a, "alignmentMs", 0...100, 40)
        let gain = try number(a, "candidateGainDb", -60...0, 0)
        let ref = try Source(
            a.require("referencePath"), start: number(a, "referenceStart", 0...86400, 0), seconds: seconds)
        let candidate = try Source(
            a.require("candidatePath"), start: number(a, "candidateStart", 0...86400, 0), seconds: seconds)
        let shift = try alignment(ref, candidate, seconds, limit)
        let offset = Double(shift.lag) / Double(candidate.rate)
        let skipA = Int((max(0, -offset) * Double(ref.rate)).rounded())
        let skipB = max(0, shift.lag)
        let duration = min(
            Double(ref.frames - skipA) / Double(ref.rate), Double(candidate.frames - skipB) / Double(candidate.rate))
        let top = min(20000, Double(min(ref.rate, candidate.rate)) / 2)
        let steps = Int((duration * 20).rounded())
        let x = try Analysis(
            ref, offset: skipA, length: Int((duration * Double(ref.rate)).rounded()), steps: steps, top: top,
            gainDb: 0)
        let y = try Analysis(
            candidate, offset: skipB, length: Int((duration * Double(candidate.rate)).rounded()), steps: steps,
            top: top, gainDb: -gain)
        try ref.check()
        try candidate.check()
        let relative = Double(skipA) / Double(ref.rate)
        var result = metrics(x, y, start: relative, seconds: duration, stereo: ref.channels == 2, alignment: shift)
        result["alignment"] =
            [
                "accepted": shift.confidence > 0, "offsetMs": studioRound(offset * 1000, 1000),
                "confidence": studioRound(shift.confidence, 1000), "anchors": shift.anchors, "reason": shift.reason,
                "limitMs": limit, "searchedMs": studioRound(shift.searchedMs, 1000), "commonSeconds": duration,
                "direction": "positive = candidate later",
            ] as Obj
        result["inputs"] =
            [
                "referenceStart": ref.start, "candidateStart": candidate.start,
                "seconds": seconds, "referenceRate": ref.rate, "candidateRate": candidate.rate,
                "referenceChannels": ref.channels, "candidateChannels": candidate.channels,
                "candidateGainDb": gain, "sharedHighHz": top,
            ] as Obj
        result["scope"] =
            "Objective feature agreement over the common interval. Times are relative to the reference start. Deltas are candidate minus reference. Mono is mirrored. One fixed level match excludes master. Confidence describes evidence coverage, not perceived quality."
        return observed(result)
    }
}
