import Foundation

/// An intentionally small search over the real, isolated Vital AU. The result
/// stays a recipe. Only an explicitly requested Rack switch can affect a host.
enum ToneMatch {
    static let words: [String: [String]] = [
        "pad": ["pad", "strings", "ambient", "atmos", "drone", "swell", "铺底", "氛围", "弦乐"],
        "bass": ["bass", "sub", "low end", "贝斯", "低音"],
        "lead": ["lead", "solo", "brass", "主音", "主奏", "独奏"],
        "keys": ["key", "piano", "organ", "bell", "electric", "键盘", "电钢琴", "钟"],
        "pluck": ["pluck", "mallet", "harp", "kalimba", "guitar", "拨弦", "短促", "吉他"],
    ]
    static func kind(_ a: Obj, _ ref: ToneProfile?) -> String? {
        if words[a.str("style")] != nil { return a.str("style") }
        let q = a.str("query").lowercased()
        if let role = VitalDesign.styles.first(where: { role in words[role]!.contains(where: q.contains) }) {
            return role
        }
        if let ref, ref.stable { return ref.role }
        return nil
    }
    static func choices(_ role: String?, query: String) -> Obj {
        let priority: [String]
        switch role {
        case "bass": priority = ["retro", "vital", "alchemy"]
        case "lead", "pluck": priority = ["vital", "retro", "alchemy"]
        default: priority = ["alchemy", "vital", "retro"]
        }
        let terms = (query.lowercased().split(whereSeparator: { $0.isWhitespace }).map(String.init)).prefix(8)
        var groups = [Obj]()
        for key in priority {
            guard let name = SynthName(rawValue: key) else { continue }
            let rows = SynthCatalog.presets(name, app: Session.appURL)
            var candidates = [(Double, Obj)]()
            for row in rows where !row.flag("system") {
                let title = row.str("name").lowercased()
                let group = row.str("category").lowercased()
                var points = 0.0
                var found = [String]()
                for word in words[role ?? ""] ?? [] {
                    if title.contains(word) {
                        points += 4
                        found.append(word)
                    } else if group.contains(word) {
                        points += 1
                        found.append(word)
                    }
                }
                for term in terms where SynthCatalog.matchesQuery(term, title + " " + group) {
                    points += 5
                    found.append(term)
                }
                if points > 0 {
                    candidates.append(
                        (
                            points,
                            [
                                "name": row.str("name"), "preset": row.str("preset"), "category": row.str("category"),
                                "matched": Array(Set(found)).sorted(),
                            ]
                        ))
                }
            }
            candidates.sort { $0.0 == $1.0 ? $0.1.str("preset") < $1.1.str("preset") : $0.0 > $1.0 }
            groups.append([
                "instrument": name.rawValue, "localFiles": rows.count,
                "candidates": candidates.prefix(4).map { $0.1 },
            ])
        }
        return compact([
            "style": role, "instruments": groups,
            "basis":
                "Role and local preset names/categories, not identification of a particular instrument in a recording. Empty lists mean no matching catalog entries.",
        ])
    }
    static func run(_ a: Obj) throws -> Obj {
        let action = try a.require("action")
        let source: ToneProfile?
        if a["path"] != nil || a["_wave"] != nil {
            source = try ToneProfile(try StudioPCM.excerpt(a, maximum: 6))
        } else {
            source = nil
        }
        let role = kind(a, source)
        var result = choices(role, query: a.str("query"))
        if let source { result["profile"] = source.info }
        if action == "recommend" { return observed(result) }
        guard let reference = source, reference.stable, let note = reference.pitch, let role,
            action == "fit", a.flag("isolatedNote")
        else {
            throw Problem(
                "match_note",
                "Use a stable isolated pitched note. A full mix or unreliable pitch is not suitable for matching.",
                source?.info ?? [:])
        }
        let length = Int((reference.duration * 1000).rounded())
        let onset = min(length - 160, max(0, Int((reference.offset * 1000).rounded())))
        let gate = max(60, min(length - onset - 45, Int((reference.hold * 1000).rounded())))
        let phrase: Obj = [
            "notes": [["pitch": note.midi, "velocity": 88, "startMs": onset, "durationMs": gate]],
            "tailMs": length - onset - gate,
        ]
        let score = try VitalScore(phrase, style: role)
        let host = try VitalHost()
        let initial = try host.state()
        let begin = ProcessInfo.processInfo.systemUptime
        struct Pass { let design: VitalDesign, audio: VitalSamples, features: ToneProfile, cost: Double, index: Int }
        var log = [Obj]()
        func trial(_ spec: Obj, _ label: String) throws -> Pass {
            guard ProcessInfo.processInfo.systemUptime - begin < 27 else {
                throw Problem("match_budget", "The isolated search exceeded the local time budget.")
            }
            var input = spec
            input["style"] = role
            if let name = a["name"] { input["name"] = name }
            let patch = try VitalDesign(input)
            let unit = log.isEmpty ? host : try VitalHost()
            guard unit.catalog == host.catalog else { throw Problem("match_changed", "The Vital catalog changed.") }
            let program = try patch.make(initial)
            try unit.loadGenerated(program)
            try VitalWorkbench.verifyStructure(program, unit.state())
            let audio = try unit.render(score)
            let features = try ToneProfile(StudioPCM(rate: 48000, left: audio.left, right: audio.right))
            let distance = reference.distance(features)
            let cost = distance + (features.levels.peak >= 1 ? 2 : 0)
            log.append([
                "candidate": label, "distance": studioRound(distance, 100000), "clipped": features.levels.peak >= 1,
                "riseMs": studioRound(features.attack * 1000),
            ])
            return Pass(design: patch, audio: audio, features: features, cost: cost, index: log.count - 1)
        }
        let base = try trial([:], "role")
        var winner = base
        let pitch = note.hz
        let center = reference.profile.centroid ?? pitch
        let spread = min(1, (reference.levels.sideRatio ?? 0) * 3)
        let attack = max(1, min(2000, reference.attack * 1100))
        let release = max(22, min(2600, reference.tail * 1400))
        let decay = max(25, min(2600, reference.hold * 940))
        let sustained = reference.hold > reference.duration * 0.52
        let cutoff = min(16500, max(180, max(1.9 * pitch, center * 3.5)))
        let shape: Obj = [
            "attackMs": attack, "decayMs": decay, "sustain": sustained ? 0.82 : 0.18, "releaseMs": release,
            "unison": spread > 0.12 ? 3 : 1, "width": spread, "detunePct": 1.4, "chorus": spread * 0.14, "delay": 0,
            "secondLevel": 0, "reverb": min(0.22, reference.tail * 0.5), "motionDepth": 0, "contour": 0,
            "levelDb": -11, "resonance": 0.08, "cutoffHz": cutoff,
        ]
        func take(_ spec: Obj, _ label: String) throws {
            let candidate = try trial(spec, label)
            if candidate.cost + 0.00001 < winner.cost { winner = candidate }
        }
        let tune = studioRound((note.note - Double(note.midi)) * 100)
        let tuned: Obj = ["index": 1, "cents": tune]
        let wave = center < pitch * 1.23 ? "sine" : center < pitch * 1.8 ? "triangle" : "saw"
        try take(["controls": shape, "wave": wave, "matrix": ["oscillators": [tuned]]], "envelope")
        var additive = tuned
        additive["frames"] = [["position": 0, "harmonics": reference.partials] as Obj]
        if !reference.partials.isEmpty {
            let original = shape.merging(["cutoffHz": 16500.0, "reverb": 0.0]) { _, x in x }
            try take(["controls": original, "wave": "sine", "matrix": ["oscillators": [additive]]], "harmonics")
            try take(["controls": shape, "matrix": ["oscillators": [additive]]], "filtered harmonics")
        }
        var bestShape = winner.design.controls
        let old = bestShape["cutoffHz"] ?? 10000
        for factor in [0.53, 1.9] {
            let goal = min(17000, max(60, old * factor))
            if abs(goal - old) < 10 { continue }
            bestShape["cutoffHz"] = goal
            try take(["controls": bestShape, "wave": winner.design.wave, "matrix": winner.design.matrix], "filter")
        }
        for sustain in [0.04, 0.97] {
            var controls = winner.design.controls
            controls["sustain"] = sustain
            controls["releaseMs"] = max(10, min(2900, release * (sustain > 0.5 ? 0.65 : 1.6)))
            try take(
                ["controls": controls, "wave": winner.design.wave, "matrix": winner.design.matrix], "articulation")
        }
        guard winner.cost < 2 else { throw Problem("match_overload", "No unclipped candidate was available.") }
        let id = try VitalWorkbench.snapshot(winner.design, score: score, catalog: host.catalog)
        result["attempts"] = log
        result["bestIndex"] = winner.index
        result["objectiveImproved"] = winner.index != 0
        result["baselineDistance"] = studioRound(base.cost, 100000)
        result["bestDistance"] = studioRound(winner.cost, 100000)
        result["metric"] =
            "Weighted band energy, envelope, centroid, stereo side ratio, harmonic amplitudes and pitch. Lower is closer, not a preference score."
        result["snapshot"] = id
        result["recipe"] = winner.design.recipe.merging(phrase) { _, v in v }
        result["render"] = try winner.audio.measure()
        result["instrument"] = "vital"
        result["scope"] =
            "Fit one synthetic note. No attempt to load a source preset, identify the original synth, edit Logic, save a file, or play anything. Send recipe and snapshot to logic_rack only after separate review."
        if a.flag("includeAudio") {
            let list = [base, winner].enumerated().map { i, x in
                Listening.Take(
                    pcm: StudioPCM(rate: 48000, left: x.audio.left, right: x.audio.right), start: 0,
                    label: i == 0 ? "基础音色" : "匹配候选", sourceChannels: 2)
            }
            var heard = try Listening.compare(list, target: -18, includeAudio: true)
            result["_clips"] = heard.removeValue(forKey: "_clips")
            result["audition"] = heard
        }
        return verified(
            result,
            "Rendered isolated Vital candidates on the same note and retained the original whenever the measured distance did not improve."
        )
    }
}
