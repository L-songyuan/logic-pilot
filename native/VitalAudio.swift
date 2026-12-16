import AVFoundation
import Accelerate
import Foundation

struct VitalScore {
    struct Event {
        let at: Int
        let pitch: UInt8
        let velocity: UInt8
        var on: Bool { velocity > 0 }
    }
    let events: [Event]
    let frames: Int
    let notes: [Obj]
    init(_ args: Obj, style: String) throws {
        func note(_ pitch: Int, _ start: Int, _ length: Int, _ velocity: Int) -> Obj {
            ["pitch": pitch, "startMs": start, "durationMs": length, "velocity": velocity]
        }
        let pad = [
            note(50, 0, 2700, 61), note(57, 35, 2650, 55), note(60, 70, 2600, 56), note(65, 96, 2570, 59),
            note(76, 132, 2510, 48),
            note(46, 2970, 2490, 58), note(53, 3020, 2450, 53), note(60, 3050, 2400, 55), note(62, 3100, 2340, 51),
            note(69, 3135, 2320, 46),
        ]
        let melody = [
            note(62, 0, 460, 84), note(65, 520, 230, 70), note(69, 790, 930, 72), note(72, 1830, 410, 65),
            note(67, 2330, 320, 81), note(65, 2710, 340, 74), note(62, 3130, 780, 65),
        ]
        let bass = [
            note(38, 0, 430, 91), note(38, 510, 210, 64), note(45, 765, 185, 65), note(36, 1030, 600, 84),
            note(34, 1810, 390, 75), note(36, 2320, 320, 80), note(38, 2770, 920, 88),
        ]
        let pluck = [62, 69, 74, 77, 81, 77, 74, 69, 58, 65, 70, 74, 81, 77, 74, 69].enumerated().map {
            note($0.element, $0.offset * 240, 177, $0.offset % 4 == 0 ? 88 : ($0.offset % 2 == 0 ? 70 : 56))
        }
        let defaults = style == "pad" ? pad : style == "bass" ? bass : style == "pluck" ? pluck : melody
        let input = args["notes"] as? [Obj] ?? defaults
        guard !input.isEmpty, input.count <= 128 else { throw Problem("phrase_size", "Use 1–128 MIDI notes.") }
        var list = [Event]()
        var rows = [Obj]()
        for n in input {
            let p = n.int("pitch", -1)
            let velocity = n.int("velocity", 76)
            let start = n.int("startMs", -1)
            let length = n.int("durationMs", -1)
            guard (0...127).contains(p), (1...127).contains(velocity), (0...11998).contains(start),
                (1...11999).contains(length), start + length <= 11999
            else {
                throw Problem(
                    "phrase_note", "Use MIDI pitch 0–127, velocity 1–127 and nonnegative times within 12 s.")
            }
            list.append(Event(at: start * 48, pitch: UInt8(p), velocity: UInt8(velocity)))
            list.append(Event(at: (start + length) * 48, pitch: UInt8(p), velocity: 0))
            rows.append(note(p, start, length, velocity))
        }
        list.sort { a, b in
            if a.at != b.at { return a.at < b.at }
            if a.on != b.on { return !a.on }
            return a.pitch < b.pitch
        }
        var sounding = Set<UInt8>()
        for event in list {
            if event.on {
                guard sounding.insert(event.pitch).inserted, sounding.count <= 12 else {
                    throw Problem(
                        "phrase_overlap", "Overlapping identical pitches or more than twelve simultaneous notes.")
                }
            } else {
                sounding.remove(event.pitch)
            }
        }
        let tail = args.int("tailMs", style == "pad" ? 3400 : 1600)
        guard (1...6000).contains(tail), let last = list.last, last.at + 48 * tail <= 576000 else {
            throw Problem("phrase_tail", "The last note plus its release tail must fit in 12 seconds.")
        }
        notes = rows
        events = list
        frames = last.at + 48 * tail
    }
}

struct VitalSamples {
    var left = [Float](), right = [Float]()
    var frames: Int { left.count }
    var peak: Double { Double(max(left.lazy.map { abs($0) }.max() ?? 0, right.lazy.map { abs($0) }.max() ?? 0)) }
    /// Hann-windowed power spectrum summed over both channels. DC is
    /// excluded. The feature is a power-weighted centroid, in hertz.
    func centroid() -> Double? {
        let n = 2048
        guard frames >= n, right.count == frames, let fft = vDSP_create_fftsetupD(11, FFTRadix(kFFTRadix2)) else {
            return nil
        }
        defer { vDSP_destroy_fftsetupD(fft) }
        let window = (0..<n).map { 0.5 - 0.5 * cos(2 * Double.pi * Double($0) / Double(n - 1)) }
        var real = [Double](repeating: 0, count: n)
        var imag = real
        var total = 0.0
        var weights = 0.0
        for channel in [left, right] {
            for start in stride(from: 0, through: frames - n, by: n) {
                for j in 0..<n {
                    real[j] = Double(channel[start + j]) * window[j]
                    imag[j] = 0
                }
                real.withUnsafeMutableBufferPointer { r in
                    imag.withUnsafeMutableBufferPointer { i in
                        var z = DSPDoubleSplitComplex(realp: r.baseAddress!, imagp: i.baseAddress!)
                        vDSP_fft_zipD(fft, &z, 1, 11, FFTDirection(FFT_FORWARD))
                    }
                }
                for j in 1..<(n / 2) {
                    let power = real[j] * real[j] + imag[j] * imag[j]
                    total += power
                    weights += power * Double(j)
                }
            }
        }
        guard total > 1e-14 else { return nil }
        return (weights / total * Double(VitalHost.sampleRate) / Double(n) * 10).rounded() / 10
    }

    func measure() throws -> Obj {
        guard frames > 0, frames == right.count, frames <= 576000 else {
            throw Problem("vital_length", "Invalid offline stereo buffer.")
        }
        var a = 0.0
        var b = 0.0
        var c = 0.0
        var maximum = 0.0
        var clipping = 0
        var tail = 0.0
        for i in 0..<frames {
            let l = Double(left[i])
            let r = Double(right[i])
            guard l.isFinite, r.isFinite else { throw Problem("vital_samples", "Invalid signal.") }
            a += l * l
            b += r * r
            c += l * r
            let p = max(abs(l), abs(r))
            maximum = max(maximum, p)
            if i >= frames - 2400 { tail = max(tail, p) }
            if p >= 1 { clipping += 1 }
        }
        guard maximum > 0.000001 else {
            throw Problem("vital_silent", "No usable signal from this patch. No output written.")
        }
        let db = roundedDB(maximum)
        return compact([
            "frames": frames, "sampleRate": VitalHost.sampleRate,
            "seconds": Double(frames) / 48000, "channels": 2, "peakDbFS": db,
            "rmsDbFS": roundedDB(sqrt((a + b) / Double(2 * frames))), "tailPeakDbFS": roundedDB(tail),
            "fullScaleFrames": clipping, "powerCentroidHz": centroid(),
            "correlation": a * b > 1e-20 ? min(1, max(-1, c / sqrt(a * b))) : nil,
        ])
    }
    func audio() -> Data {
        // Last-resort headroom on preview copies. Never boost quiet patches.
        let gain = min(1.0, 0.94 / max(peak, 1e-9))
        var pcm = [Int16]()
        pcm.reserveCapacity(2 * frames)
        for i in 0..<frames {
            let fade = min(1.0, Double(frames - 1 - i) / 960)
            let factor = 32767 * gain * fade
            pcm.append(Int16((Double(left[i]) * factor).rounded()))
            pcm.append(Int16((Double(right[i]) * factor).rounded()))
        }
        return wav(pcm, channels: 2, rate: 48000)
    }
}

extension VitalScore {
    /// Type 0 SMF, 120 BPM, 500 ticks per quarter. One tick is exactly one
    /// millisecond, so note positions match the rendered 48 kHz phrase.
    func midi() -> Data {
        var track: [UInt8] = [0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20, 0, 0xff, 0x58, 4, 4, 2, 24, 8]
        func delta(_ ticks: Int) {
            var n = ticks
            var encoded = [UInt8(ticks & 0x7f)]
            n >>= 7
            while n > 0 {
                encoded.append(0x80 | UInt8(n & 0x7f))
                n >>= 7
            }
            track.append(contentsOf: encoded.reversed())
        }
        var previous = 0
        for event in events {
            let position = event.at / 48
            delta(position - previous)
            track.append(contentsOf: [event.on ? 0x90 : 0x80, event.pitch, event.velocity])
            previous = position
        }
        delta(frames / 48 - previous)
        track.append(contentsOf: [0xff, 0x2f, 0])
        var bytes = Data("MThd".utf8)
        bytes.append(contentsOf: [0, 0, 0, 6, 0, 0, 0, 1, 1, 244])
        bytes.append(contentsOf: "MTrk".utf8)
        var size = UInt32(track.count).bigEndian
        withUnsafeBytes(of: &size) { bytes.append(contentsOf: $0) }
        bytes.append(contentsOf: track)
        return bytes
    }
}
