import Foundation

enum StudioMix {
    static func run(_ a: Obj) throws -> Obj {
        let writing = a.str("action") == "render"
        guard a.str("action") == "preview" || (writing && a.flag("confirm")),
            let tracks = a["inputs"] as? [Obj], (1...48).contains(tracks.count)
        else { throw Problem("mix_input", "Review the proposed render and choose 1–48 verified sources.") }
        let range = try MixRange(a)
        let rate = range.rate
        let total = range.total
        let src = Double(range.start) / Double(rate)
        let echo = tracks.contains {
            if let s = $0["settings"] as? Obj { return s["delaySendDb"] != nil && !s.flag("mute") }
            return false
        }
        let room = tracks.contains {
            if let s = $0["settings"] as? Obj { return s["reverbSendDb"] != nil && !s.flag("mute") }
            return false
        }
        let keyed = tracks.filter { ($0["settings"] as? Obj)?["sidechainTrack"] != nil }.count
        guard total * (tracks.count + keyed) <= 240_000_000 else {
            throw Problem(
                "mix_budget", "Use a shorter selection or fewer tracks. Maximum 240M stereo track-frames per render.")
        }
        let space = a["space"] as? Obj ?? [:]
        let master = a["master"] as? Obj ?? [:]
        let withStems = a.flag("includeStems")
        var original = StudioPCM.blank(total, rate: rate)
        var processed = StudioPCM.blank(total, rate: rate)
        var ambience = StudioPCM.blank(room ? total : 0, rate: rate)
        var delays = StudioPCM.blank(echo ? total : 0, rate: rate)
        var masking = StudioMasking()
        var reports = [Obj]()
        var returns = [Obj]()
        var printouts = [Obj]()
        func printStem(_ pcm: StudioPCM, _ levels: StudioMeasurement, _ track: Int, _ path: String) throws {
            guard withStems else { return }
            let compensate = studioRound(max(0, studioDb(levels.truePeak) + 0.1), 100000)
            guard compensate <= 6 else {
                throw Problem(
                    "stem_peak",
                    "A stem requires more than 6 dB of gain compensation. Lower its level or disable includeStems.",
                    ["track": track])
            }
            var note: Obj = ["track": track, "gainDb": compensate]
            if writing {
                let output = try StudioWave.write(pcm, path: path, trimDb: -compensate)
                note.merge(output) { _, v in v }
            }
            printouts.append(note)
        }
        for (index, track) in tracks.enumerated() {
            let title = try track.require("name")
            let settings = track["settings"] as? Obj ?? [:]
            let id = index + 1
            var material = try range.assemble(track, original: &original)
            if settings.flag("mute") {
                reports.append(["track": id, "name": title, "muted": true])
                continue
            }
            var strip = try StudioStrip(settings, rate: rate)
            var key: StudioPCM?
            if settings["sidechainTrack"] != nil {
                let ref = settings.int("sidechainTrack")
                guard ref != id, tracks.indices.contains(ref - 1), strip.dynamics != nil else {
                    throw Problem("mix_key", "Choose another track and a compressor.")
                }
                key = try range.assemble(tracks[ref - 1], original: &original, addToOriginal: false)
            }
            try strip.process(&material, key: key)
            key = nil
            let levels = try StudioMeasurement(material)
            let spectrum = try StudioSpectrum.analyze(material, step: masking.step, harmonic: false)
            masking.stems.append(.init(track: id, title: title, scan: spectrum))
            reports.append(
                compact([
                    "track": id, "name": title, "postFader": levels.item, "spectrum": spectrum.full.summary,
                    "compressor": strip.dynamics?.report, "sidechainTrack": settings["sidechainTrack"],
                    "saturation": settings["saturation"],
                ]))
            if settings["delaySendDb"] != nil {
                let db = try studioValue(settings, "delaySendDb", -72...0, -20)
                delays.add(material, gain: Float(studioAmplitude(db)))
            }
            if settings["reverbSendDb"] != nil {
                let db = try studioValue(settings, "reverbSendDb", -72...0, -20)
                ambience.add(material, gain: Float(studioAmplitude(db)))
            }
            processed.add(material)
            try printStem(material, levels, id, track.str("printPath"))
        }
        guard !masking.stems.isEmpty else { throw Problem("mix_muted", "Choose at least one audible channel.") }
        if room {
            let settings = try StudioSpace.reverb(&ambience, space)
            let levels = try StudioMeasurement(ambience)
            returns.append(["name": "reverb", "settings": settings, "levels": levels.item])
            processed.add(ambience)
            try printStem(ambience, levels, -1, a.str("reverbPath"))
        }
        if echo {
            let settings = try StudioSpace.echo(&delays, space, tempo: a.number("bpm"))
            let levels = try StudioMeasurement(delays)
            returns.append(["name": "delay", "settings": settings, "levels": levels.item])
            processed.add(delays)
            try printStem(delays, levels, -2, a.str("delayPath"))
        }
        let before = try StudioMeasurement(original)
        let (after, limiting) = try StudioMaster.finish(&processed, master)
        let originalSpectrum = try StudioSpectrum.analyze(original, step: 1, harmonic: false).full
        let outputSpectrum = try StudioSpectrum.analyze(processed, step: 1, harmonic: false).full
        let offset = try studioValue(a, "listenAt", 0...range.seconds, 0)
        let start = Int((offset * Double(rate)).rounded())
        let seconds = try studioValue(a, "listenSeconds", 0.4...12, min(8, 864000 / Double(rate)))
        let n = min(total - start, Int((seconds * Double(rate)).rounded()))
        guard n >= Int(0.4 * Double(rate)), n <= 864000 else {
            throw Problem("listen_window", "Select a shorter audition inside the mix with at least 400 ms remaining.")
        }
        let listenStart = Double(start) / Double(rate)
        let takes = [
            Listening.Take(pcm: original.window(start, n), start: listenStart, label: "原始编排", sourceChannels: 2),
            Listening.Take(pcm: processed.window(start, n), start: listenStart, label: "混音版本", sourceChannels: 2),
        ]
        var listening = try Listening.compare(takes, target: -18, includeAudio: writing || a.flag("includeAudio"))
        let media = listening.removeValue(forKey: "_clips")
        let collisions = masking.report(start: src, seconds: range.partSeconds)
        var alerts = [String]()
        if before.truePeak > 1 { alerts.append("original_above_full_scale") }
        if after.peak == 0 { alerts.append("silent_output") }
        if let corr = after.correlation, corr < 0.1 { alerts.append("check_mono_compatibility") }
        if let side = outputSpectrum.summary.number("lowSideEnergyRatio"), side > 0.4 {
            alerts.append("check_bass_in_mono")
        }
        if limiting["targetLUFS"] != nil && !limiting.flag("withinHalfLU") {
            alerts.append("loudness_target_not_reached")
        }
        if (limiting.number("limitedPercent") ?? 0) > 20 { alerts.append("check_limiter_action") }
        if (after.crestDb ?? 20) < 6 { alerts.append("check_transients") }
        if !returns.isEmpty {
            let count = min(total, rate / 20)
            var peak: Float = 0
            for j in (total - count)..<total { peak = max(peak, abs(processed.left[j]), abs(processed.right[j])) }
            if peak > 0.001 { alerts.append("check_tail_boundary") }
        }
        var out: Obj = [
            "sampleRate": rate, "frames": total, "start": src, "seconds": range.seconds,
            "tailSeconds": Double(range.tail) / Double(rate),
            "tracks": reports, "returns": returns, "original": before.item, "output": after.item,
            "difference": StudioReference.delta(after, before), "master": limiting,
            "originalSpectrum": originalSpectrum.summary, "outputSpectrum": outputSpectrum.summary,
            "overlaps": collisions, "checks": alerts, "audition": listening, "prints": printouts,
            "scope":
                "Offline render of the selected timeline with reset processor state at its start. A is the unprocessed arrangement, B the mix. 250 ms band overlap cues in timeline seconds are not proof of masking. The master is separate from pre-master stems. No MIDI macro, third-party insert or Logic project was changed.",
        ]
        out["_clips"] = media
        if writing {
            out["file"] = try StudioWave.write(
                processed, path: a.require("output"), dither: master["dither"] as? Bool ?? true)
            return verified(out, "New PCM24 files written. Check disk readback before use.")
        }
        return observed(out)
    }
}
