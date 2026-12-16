import Foundation

struct StudioEnvelope {
    private var points = [(frame: Int, value: Double)]()
    private var index = 0
    let fallback: Double
    init(_ input: [Obj]?, bounds: ClosedRange<Double>, fallback: Double) throws {
        self.fallback = fallback
        if let input {
            guard (1...256).contains(input.count) else { throw Problem("mix_envelope", "Invalid lane length.") }
            for p in input {
                let frame = p.int("frame", -1)
                guard frame > (points.last?.frame ?? -1), let value = p.number("value"), bounds.contains(value) else {
                    throw Problem("mix_envelope", "Envelope times or levels changed.")
                }
                points.append((frame, value))
            }
        }
    }
    @inline(__always) mutating func read(_ frame: Int) -> Double {
        if points.isEmpty { return fallback }
        while index + 1 < points.count && frame >= points[index + 1].frame { index += 1 }
        let left = points[index]
        if frame <= left.frame || index + 1 == points.count { return left.value }
        let right = points[index + 1]
        return left.value + (right.value - left.value) * Double(frame - left.frame) / Double(right.frame - left.frame)
    }
}

struct MixRange {
    let rate: Int, start: Int, frames: Int, tail: Int, fade: Int
    var total: Int { frames + tail }
    var partSeconds: Double { Double(frames) / Double(rate) }
    var seconds: Double { Double(total) / Double(rate) }
    init(_ spec: Obj) throws {
        rate = spec.int("sampleRate")
        start = spec.int("startFrame", -1)
        frames = spec.int("frames", -1)
        tail = spec.int("tailFrames", -1)
        guard (32000...192000).contains(rate), (0...rate * 86400).contains(start), (0...rate * 10).contains(tail),
            (rate * 2 / 5...24_000_000).contains(frames), frames + tail <= 24_000_000
        else {
            throw Problem("mix_window", "Choose 0.4 seconds or more and at most 24 million frames including returns.")
        }
        fade = Int(((try studioValue(spec, "fadeMs", 0...25, 3)) * Double(rate) / 1000).rounded())
    }
    struct Slice {
        let at: Int, source: Int
        var length: Int
    }
    func assemble(_ track: Obj, original: inout StudioPCM, addToOriginal: Bool = true) throws -> StudioPCM {
        let file = try track.require("path")
        let sourceFrames = track.int("sourceFrames")
        let channelCount = track.int("channels")
        let settings = track["settings"] as? Obj ?? [:]
        let base = try studioValue(track, "gainDb", -60...6, 0)
        let panOffset = try studioValue(settings, "panOffset", -1...1, 0)
        var volume = try StudioEnvelope(track["volume"] as? [Obj], bounds: -96...6, fallback: base)
        var pan = try StudioEnvelope(track["pan"] as? [Obj], bounds: -1...1, fallback: 0)
        guard sourceFrames > 0, sourceFrames < 10_000_000_000, (1...2).contains(channelCount),
            let input = track["clips"] as? [Obj], (1...240).contains(input.count)
        else {
            throw Problem("mix_source", "Check the sync source.")
        }
        var clips = [Slice]()
        for clip in input.sorted(by: { $0.int("at") < $1.int("at") }) {
            let at = clip.int("at", -1)
            let source = clip.int("source", -1)
            let length = clip.int("frames", -1)
            guard (0...rate * 86400).contains(at), (0...sourceFrames).contains(source),
                (1...sourceFrames).contains(length), source + length <= sourceFrames
            else {
                throw Problem("mix_clip", "Clip no longer fits the audio.")
            }
            if let last = clips.last {
                guard last.at + last.length <= at else { throw Problem("mix_clip", "Overlapping clips.") }
                if last.at + last.length == at && last.source + last.length == source {
                    clips[clips.count - 1].length += length
                    continue
                }
            }
            clips.append(Slice(at: at, source: source, length: length))
        }
        var post = StudioPCM.blank(total, rate: rate)
        let mono = channelCount == 1
        let fixedGain = studioAmplitude(base)
        for c in clips {
            let lo = max(start, c.at)
            let hi = min(start + frames, c.at + c.length)
            if hi <= lo { continue }
            let source = c.source + lo - c.at
            let pcm = try StudioPCM.read(
                file, start: Double(source) / Double(rate), seconds: Double(hi - lo) / Double(rate), maxFrames: frames
            )
            guard pcm.count == hi - lo, pcm.channels == channelCount, pcm.rate == rate else {
                throw Problem("mix_format", "Decoded clip length, sample rate or channels differ from the manifest.")
            }
            let fadeIn = source > 0 ? min(fade, pcm.count / 2) : 0
            let fadeOut = source + pcm.count < sourceFrames ? min(fade, pcm.count / 2) : 0
            let automated = track["volume"] != nil
            for j in 0..<pcm.count {
                let t = lo + j
                let i = t - start
                var level = automated ? studioAmplitude(volume.read(t)) : fixedGain
                if j < fadeIn { level *= Double(j) / Double(fadeIn) }
                if pcm.count - 1 - j < fadeOut { level *= Double(pcm.count - 1 - j) / Double(fadeOut) }
                let a = pan.read(t)
                let b = max(-1, min(1, a + panOffset))
                let l = Double(pcm.left[j]) * level
                let r = mono ? l : Double(pcm.right[j]) * level
                if mono {
                    if addToOriginal {
                        original.left[i] += Float(l * sqrt(0.5 * (1 - a)))
                        original.right[i] += Float(r * sqrt(0.5 * (1 + a)))
                    }
                    post.left[i] = Float(l * sqrt(0.5 * (1 - b)))
                    post.right[i] = Float(r * sqrt(0.5 * (1 + b)))
                } else {
                    if addToOriginal {
                        original.left[i] += Float(l * min(1, 1 - a))
                        original.right[i] += Float(r * min(1, 1 + a))
                    }
                    post.left[i] = Float(l * min(1, 1 - b))
                    post.right[i] = Float(r * min(1, 1 + b))
                }
            }
        }
        return post
    }
}
