import CryptoKit
import Foundation

/// Fixed-duration Vital audition and optional parameter refinement. Rendering
/// returns measurements and an optional WAV. Export is a separate write.
enum VitalWorkbench {
    struct Pass {
        let design: VitalDesign
        let edits: [Obj]
        let state: Obj
        let samples: VitalSamples
        let stats: Obj
    }
    static func json(_ input: Any) throws -> Data {
        try JSONSerialization.data(withJSONObject: input, options: [.sortedKeys, .withoutEscapingSlashes])
    }
    static func sha(_ bytes: Data) -> String { SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined() }
    static func snapshot(_ design: VitalDesign, score: VitalScore, catalog: String) throws -> String {
        let key: Obj = [
            "design": design.recipe, "notes": score.notes, "frames": score.frames, "catalog": catalog, "format": 1,
        ]
        return "tone_" + String(sha(try json(key)).prefix(32))
    }

    static func run(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        guard ["render", "refine", "export"].contains(action) else {
            throw Problem("vital_action", "Use render, refine or export.")
        }
        let design = try VitalDesign(args)
        let score = try VitalScore(args, style: design.style)
        let requestedPeak = args.number("targetPeakDbFS")
        let requestedHz = args.number("targetCentroidHz")
        let rawNames = Set(design.changes.map { $0.str("name") })
        if action == "refine" {
            guard requestedPeak != nil || requestedHz != nil else {
                throw Problem("vital_target", "Set targetPeakDbFS or targetCentroidHz.")
            }
            guard requestedPeak.map({ (-30 ... -3).contains($0) && !rawNames.contains("Volume") }) ?? true,
                requestedHz.map({ (40...8000).contains($0) && !rawNames.contains("Filter 1 Cutoff") }) ?? true
            else {
                throw Problem(
                    "vital_conflict",
                    "Use achievable target ranges and avoid a raw override of a control under refinement.")
            }
        } else if requestedPeak != nil || requestedHz != nil {
            throw Problem("vital_target", "Use the refine action for measured targets.")
        }
        if action == "export", !args.flag("confirm") || args.str("snapshot").isEmpty {
            throw Problem(
                "confirmation_required",
                "Render the design first. Supply the resulting recipe, snapshot and confirm=true for export.")
        }
        let host = try VitalHost()
        let token = try snapshot(design, score: score, catalog: host.catalog)
        if action == "export", token != args.str("snapshot") {
            throw Problem(
                "vital_stale",
                "Design, notes or Audio Unit changed. Render the desired result again before exporting.")
        }
        let initial = try host.state()
        let begin = ProcessInfo.processInfo.systemUptime
        var history = [Obj]()
        func evaluate(_ patch: VitalDesign) throws -> Pass {
            guard ProcessInfo.processInfo.systemUptime - begin < 28 else {
                throw Problem("vital_deadline", "Offline refinement time limit. No files written.")
            }
            // Time-based effects can retain state across renders. Compare each
            // candidate from a fresh instance to avoid optimizing a previous tail.
            let voice = history.isEmpty ? host : try VitalHost()
            guard voice.catalog == host.catalog else {
                throw Problem("vital_version", "Vital changed during refinement.")
            }
            let preset = try patch.make(initial)
            try voice.loadGenerated(preset)
            let moves = try voice.apply(patch.changes)
            let content = try voice.state()
            try verifyStructure(preset, content)
            let samples = try voice.render(score)
            let stats = try samples.measure()
            history.append(
                compact([
                    "cutoffHz": patch.controls["cutoffHz"], "levelDb": patch.controls["levelDb"],
                    "tone": patch.controls["tone"],
                    "powerCentroidHz": stats["powerCentroidHz"], "peakDbFS": stats["peakDbFS"],
                    "fullScaleFrames": stats["fullScaleFrames"],
                ]))
            return Pass(design: patch, edits: moves, state: content, samples: samples, stats: stats)
        }
        var best = try evaluate(design)
        if let target = requestedHz {
            var lower = 32.0
            var upper = 17500.0
            var last = best
            func loss(_ pass: Pass) -> Double { abs(log(max(1, pass.stats.number("powerCentroidHz") ?? 0) / target)) }
            for _ in 0..<3 {
                if loss(best) < 0.046 { break }
                guard let actual = last.stats.number("powerCentroidHz"), let cutoff = last.design.controls["cutoffHz"]
                else { break }
                if actual < target { lower = cutoff } else { upper = cutoff }
                if upper - lower < 4 { break }
                var next = design
                next.controls["cutoffHz"] = (sqrt(upper * lower) * 10).rounded() / 10
                last = try evaluate(next)
                if loss(last) < loss(best) { best = last }
            }
        }
        if let target = requestedHz, let actual = best.stats.number("powerCentroidHz"),
            abs(actual - target) > 0.08 * target, !rawNames.contains("Oscillator 1 Wave Frame"),
            best.design.wave != "sine"
        {
            var candidate = best.design
            candidate.controls["tone"] = actual < target ? 1 : 0
            let trial = try evaluate(candidate)
            if let hz = trial.stats.number("powerCentroidHz"), abs(hz - target) < abs(actual - target) {
                best = trial
            }
        }
        if let target = requestedPeak {
            for _ in 0..<2 {
                guard let actual = best.stats.number("peakDbFS"), let old = best.design.controls["levelDb"],
                    abs(actual - target) > 0.24
                else { break }
                let nextLevel = (max(-36, min(0, old + target - actual)) * 100).rounded() / 100
                if abs(old - nextLevel) < 0.02 { break }
                var next = best.design
                next.controls["levelDb"] = nextLevel
                let trial = try evaluate(next)
                guard let new = trial.stats.number("peakDbFS"), abs(new - target) < abs(actual - target) else {
                    break
                }
                best = trial
            }
        }
        let id = try snapshot(best.design, score: score, catalog: host.catalog)
        var recipe = best.design.recipe
        recipe["notes"] = score.notes
        recipe["tailMs"] = (score.frames - (score.events.last?.at ?? 0)) / 48
        var result: Obj = [
            "instrument": "vital", "version": host.version, "catalog": host.catalog,
            "snapshot": id, "recipe": recipe, "render": best.stats, "moves": best.edits, "attempts": history,
            "scope":
                "A separate Vital instance. No Logic project, global input or output device used. Recipe controls run before raw AU overrides. Peak and spectral targets refer to the specified phrase.",
            "previewGain": min(1, 0.94 / max(1e-9, best.samples.peak)), "endFadeMs": 20,
        ]
        if let d = requestedPeak, let observed = best.stats.number("peakDbFS") {
            result["peakTarget"] = compact([
                "requested": d, "observed": observed, "withinTolerance": abs(observed - d) <= 0.5, "toleranceDb": 0.5,
            ])
        }
        if let hz = requestedHz, let observed = best.stats.number("powerCentroidHz") {
            result["centroidTarget"] = compact([
                "requested": hz, "observed": observed, "withinTolerance": abs(observed - hz) <= 0.1 * hz,
                "relativeTolerance": 0.1,
            ])
        }
        if args.flag("_package") {
            let bytes = try json(best.state)
            guard action == "render", args.str("snapshot") == id,
                let settings = best.state["settings"] as? Obj, settings.number("sample_on") == 0,
                bytes.count <= 1024 * 1024
            else {
                throw Problem(
                    "vital_package", "Use a fresh, rendered, sample-free Vital recipe and matching snapshot.")
            }
            result["_preset"] = bytes.base64EncodedString()
            result["presetSHA256"] = sha(bytes)
        }
        if args.flag("includeAudio") { result["_audio"] = best.samples.audio().base64EncodedString() }
        if action == "export" {
            let bytes = try json(best.state)
            let copy = try VitalHost()
            guard copy.catalog == host.catalog, let decoded = try JSONSerialization.jsonObject(with: bytes) as? Obj
            else { throw Problem("vital_reload", "Cannot verify the preset in a second instance.") }
            try copy.loadGenerated(decoded)
            let fresh = try copy.state()
            try verifyStructure(best.state, fresh)
            let replay = try copy.render(score)
            result["reloadedRender"] = try replay.measure()
            result["samePreviewPCM"] = replay.audio() == best.samples.audio()
            let manifest: Obj = [
                "schema": 1, "version": host.version, "catalog": host.catalog, "snapshot": id, "recipe": recipe,
                "render": best.stats, "reloadedRender": result["reloadedRender"] as Any, "presetSHA256": sha(bytes),
            ]
            result["files"] = try write(
                design: best.design, id: id, preset: bytes, audio: best.samples.audio(), midi: score.midi(),
                manifest: try json(manifest), directory: args.str("directory"))
            return verified(
                result,
                "A newly instantiated Vital reloaded the serialized patch and rendered the phrase. Four new files matched their SHA-256 checks."
            )
        }
        return verified(
            result,
            "Vital accepted the patch and completed an offline render. See the target-specific tolerance fields for refinement results."
        )
    }
    static func verifyStructure(_ a: Obj, _ b: Obj) throws {
        guard a.str("preset_name") == b.str("preset_name"),
            (1...4).allSatisfy({ a.str("macro\($0)") == b.str("macro\($0)") }),
            let old = a["settings"] as? Obj, let new = b["settings"] as? Obj,
            let wanted = old["modulations"] as? [Obj], let routes = new["modulations"] as? [Obj],
            wanted.count == routes.count,
            zip(wanted, routes).allSatisfy({
                $0.str("source") == $1.str("source") && $0.str("destination") == $1.str("destination")
            }),
            let tables = new["wavetables"] as? [Obj], let originals = old["wavetables"] as? [Obj], tables.count == 3,
            originals.count == tables.count
        else { throw Problem("vital_structure", "Preset label, macros or modulation routes did not round-trip.") }
        guard let lfos = old["lfos"] as? [Obj], let back = new["lfos"] as? [Obj], lfos.count == back.count else {
            throw Problem("vital_lfo", "Missing LFO shapes.")
        }
        for (l, r) in zip(lfos, back) {
            for key in ["points", "powers"] {
                guard let p = l[key] as? [Double], let q = r[key] as? [Double], p.count == q.count,
                    l.flag("smooth") == r.flag("smooth"), zip(p, q).allSatisfy({ abs($0 - $1) < 0.00002 })
                else {
                    throw Problem("vital_lfo", "LFO shape changed on readback.")
                }
            }
        }
        func frames(_ table: Obj) -> [Obj] {
            let groups = table["groups"] as? [Obj]
            let chain = groups?.first?["components"] as? [Obj]
            return chain?.first?["keyframes"] as? [Obj] ?? []
        }
        for (before, after) in zip(originals, tables) {
            let previous = frames(before)
            let actual = frames(after)
            guard !actual.isEmpty, actual.count == previous.count, before.str("name") == after.str("name"),
                zip(previous, actual).allSatisfy({
                    $0.int("position") == $1.int("position") && $0.str("wave_data") == $1.str("wave_data")
                })
            else { throw Problem("vital_waveform", "Vital did not retain one of the authored tables.") }
        }
    }
    static func write(
        design: VitalDesign, id: String, preset: Data, audio: Data, midi: Data, manifest: Data, directory: String
    ) throws -> Obj {
        let destination: URL
        if directory.isEmpty {
            let folder = fm.homeDirectoryForCurrentUser.appendingPathComponent("Music/Logic Pilot/Sounds")
            for path in [folder.deletingLastPathComponent(), folder] {
                if !fm.fileExists(atPath: path.path) {
                    try fm.createDirectory(
                        at: path, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
                }
                guard (try? path.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == false else {
                    throw Problem("vital_directory", "Select a real directory under Music.")
                }
            }
            destination = folder.appendingPathComponent(design.name + " " + id.suffix(8), isDirectory: true)
        } else {
            guard directory.hasPrefix("/"),
                !directory.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
            else {
                throw Problem("invalid_output", "Choose an absolute, unused local folder path.")
            }
            destination = URL(fileURLWithPath: directory, isDirectory: true).standardizedFileURL
        }
        let parent = destination.deletingLastPathComponent().resolvingSymlinksInPath()
        let final = parent.appendingPathComponent(destination.lastPathComponent, isDirectory: true)
        guard !final.lastPathComponent.hasPrefix("."),
            !final.pathComponents.contains(where: { c in
                ["logicx", "component", "app", "bundle", "plugin", "vst3", "patch"].contains(
                    (c as NSString).pathExtension.lowercased())
            }),
            (try? parent.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true
        else {
            throw Problem(
                "invalid_output", "Use an existing parent folder outside application, plug-in and project bundles.")
        }
        guard !fm.fileExists(atPath: final.path), (try? fm.destinationOfSymbolicLink(atPath: final.path)) == nil
        else { throw Problem("exists", "The sound folder already exists. Nothing overwritten.") }
        let work = parent.appendingPathComponent(".logic-pilot-" + UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: work, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: work) }
        let files = [
            ("preset", design.name + ".vital", preset), ("preview", design.name + ".wav", audio),
            ("midi", design.name + ".mid", midi), ("snapshot", "recipe.json", manifest),
        ]
        var result = Obj()
        for (key, name, data) in files {
            let file = work.appendingPathComponent(name)
            try data.write(to: file, options: .withoutOverwriting)
            guard try Data(contentsOf: file) == data else {
                throw Problem("write_verify", "A staged file failed readback.")
            }
            result[key] = final.appendingPathComponent(name).path
            result[key + "SHA256"] = sha(data)
        }
        Dispatch.mark("create new sound directory")
        try fm.moveItem(at: work, to: final)
        for (_, name, bytes) in files {
            guard try sha(Data(contentsOf: final.appendingPathComponent(name))) == sha(bytes) else {
                throw Problem("write_verify", "Installed sound changed during readback.")
            }
        }
        return result
    }
}
