import Foundation

enum Listening {
    struct Take {
        let pcm: StudioPCM
        let start: Double
        let label: String
        let sourceChannels: Int
    }

    // For equal-loudness auditions, lower the common target whenever any
    // excerpt runs out of true-peak headroom. Never limit just one version.
    static func compare(_ clips: [Take], target: Double?, includeAudio: Bool) throws -> Obj {
        guard (1...3).contains(clips.count), let seconds = clips.map({ $0.pcm.duration }).min(),
            seconds >= 0.39999, seconds <= 12.0001, (-36 ... -12).contains(target ?? -18)
        else {
            throw Problem(
                "listening_range", "Choose 1–3 aligned excerpts of 0.4 to 12 seconds and a target of −36 to −12 LUFS."
            )
        }
        let aligned = clips.map { take in
            take.pcm.prefix(Int((seconds * Double(take.pcm.rate)).rounded())).stereo()
        }
        let total = aligned.reduce(0) { $0 + $1.count }
        guard total <= 1_728_000 else {
            throw Problem("listening_budget", "Choose shorter excerpts. Maximum total is 1,728,000 stereo frames.")
        }
        let measurements = try aligned.map { try StudioMeasurement($0) }
        var common = target
        for m in measurements {
            guard let request = common, let measured = m.lufs, measured >= -60 else {
                common = nil
                break
            }
            common = min(request, measured + min(12, -1.05 - studioDb(m.truePeak)))
        }
        var rows = [Obj]()
        var files = [String]()
        var returned = [Double]()
        let safety = min(0, -1.05 - studioDb(measurements.map(\.truePeak).max() ?? 0))
        for (i, take) in clips.enumerated() {
            let pcm = aligned[i]
            let m = measurements[i]
            let g: Double
            if let common, let lufs = m.lufs { g = common - lufs } else { g = safety }
            let (wav, reading) = try pcm.audition(gainDb: g)
            guard studioDb(reading.truePeak) < (-0.98) else {
                throw Problem("audition_peak", "Insufficient headroom for preview.")
            }
            if let loudness = reading.lufs { returned.append(loudness) }
            rows.append([
                "id": ["A", "B", "C"][i], "label": take.label, "start": take.start, "seconds": pcm.duration,
                "frames": pcm.count, "sampleRate": pcm.rate, "sourceChannels": take.sourceChannels, "channels": 2,
                "input": m.item, "gainDb": studioRound(g, 1000), "preview": reading.item, "sha256": studioDigest(wav),
            ])
            if includeAudio { files.append(wav.base64EncodedString()) }
        }
        let spread = returned.count == clips.count ? studioRound((returned.max() ?? 0) - (returned.min() ?? 0)) : nil
        let matched =
            common != nil && (spread ?? 999) <= 0.2 && returned.allSatisfy { abs($0 - (common ?? 0)) <= 0.2 }
        var result = compact([
            "clips": rows, "seconds": seconds, "requestedLUFS": target,
            "commonLUFS": common.map { studioRound($0) }, "spreadLU": spread, "matched": matched,
            "audioCount": files.count,
            "gainMode": common != nil ? "loudness" : "linkedPeakProtection",
            "notice": target != nil && common == nil
                ? "No reliable loudness for at least one excerpt. Only shared peak protection was applied." : nil,
            "scope":
                "PCM16 stereo, mono duplicated before metering, shortest common duration, input order A/B/C. Output levels remeasured. No playback.",
        ])
        if !files.isEmpty { result["_clips"] = files }
        return observed(result)
    }
    static func read(_ args: Obj) throws -> Obj {
        guard args.str("action") == "preview", let inputs = args["clips"] as? [Obj], (1...3).contains(inputs.count)
        else {
            throw Problem("listening_inputs", "Provide one to three local files.")
        }
        let seconds = args.number("seconds") ?? 6
        guard (0.4...12).contains(seconds) else { throw Problem("listening_length", "Choose 0.4–12 seconds.") }
        let takes = try inputs.enumerated().map { i, input -> Take in
            let start = input.number("start") ?? 0
            var request = input
            request["seconds"] = seconds
            let pcm = try StudioPCM.excerpt(request, maximum: 12)
            guard pcm.count <= 1_152_000 else { throw Problem("audio_budget", "Shorten the audition excerpt.") }
            return Take(
                pcm: pcm, start: Double((start * Double(pcm.rate)).rounded()) / Double(pcm.rate),
                label: input.str("label").isEmpty ? ["A", "B", "C"][i] : String(input.str("label").prefix(80)),
                sourceChannels: pcm.channels)
        }
        let match = args["matchLoudness"] as? Bool ?? (takes.count > 1 || args.number("targetLUFS") != nil)
        return try compare(
            takes, target: match ? (args.number("targetLUFS") ?? -18) : nil, includeAudio: args.flag("includeAudio"))
    }
}
