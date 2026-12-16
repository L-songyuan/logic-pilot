import Foundation

/// Preserve existing assets and routing. No original preset, sample or path
/// from a source patch is sent to an audio host.
enum PresetVariant {
    static func limits(_ name: SynthName, _ field: String) -> ClosedRange<Double>? {
        if name == .alchemy {
            let labels = [
                "F1Cut", "F1Res", "F1Drive", "F1FxMix", "F2Cut", "F2Res", "F2Drive", "F2FxMix", "FSerMix",
                "Volume", "Pan", "Amp", "Porto", "SVAVol", "SF1Cut", "SF2Cut", "SF3Cut", "AhdAttck", "AhdDecay",
                "AhdSustn", "AhdRelse", "AhdHold", "LfoRate", "LfoAttck", "LfoDelay", "LfoPhase",
            ]
            guard let last = field.split(separator: ".").last, labels.contains(String(last)) else { return nil }
            return 0...1
        }
        guard name == .vital else { return nil }
        switch field {
        case "macro_control_1", "macro_control_2", "macro_control_3", "macro_control_4", "velocity_track",
            "delay_dry_wet", "chorus_dry_wet", "reverb_dry_wet":
            return 0...1
        case "volume": return 100...6400
        case "polyphony": return 1...16
        case "portamento_time": return -10...1
        default: break
        }
        let p = field.split(separator: "_").map(String.init)
        guard p.count >= 3, let i = Int(p[1]), i > 0 else { return nil }
        let k = p.dropFirst(2).joined(separator: "_")
        switch p[0] {
        case "osc" where i <= 3:
            switch k {
            case "level", "stereo_spread", "phase", "random_phase", "unison_blend": return 0...1
            case "pan", "tune": return -1...1
            case "wave_frame": return 0...255
            case "transpose": return -36...36
            case "unison_voices": return 1...8
            case "unison_detune": return 0...7
            default: return nil
            }
        case "env" where i <= 6:
            if ["attack", "hold", "decay", "release", "delay"].contains(k) { return 0...1.68 }
            if k == "sustain" { return 0...1 }
        case "filter" where i <= 2:
            if k == "cutoff" { return 12...135 }
            if ["resonance", "mix"].contains(k) { return 0...1 }
            if k == "drive" { return 0...18 }
            if k == "blend" { return 0...2 }
        case "lfo" where i <= 8:
            if k == "frequency" { return -5...4 }
            if k == "phase" { return 0...1 }
        case "modulation" where i <= 64:
            if k == "amount" { return -1...1 }
            if k == "power" { return -5...5 }
        default: break
        }
        return nil
    }
    static func alchemy(_ data: Data, changes: [String: Double]) throws -> Data {
        guard let text = String(data: data, encoding: .utf8), Data(text.utf8) == data else {
            throw Problem("variant_format", "Only a lossless UTF-8 Alchemy preset can be edited.")
        }
        let token = try NSRegularExpression(
            pattern: #"^([a-zA-Z0-9]+[ \t]*=[ \t]*)([-+]?[0-9]+(?:\.[0-9]+)?)(?=[ \t\r\n]|$)"#)
        var duplicate = false
        var used = Set<String>()
        var counts = [String: Int]()
        var block = ""
        var out = ""
        text.enumerateSubstrings(in: text.startIndex..., options: [.byLines, .substringNotRequired]) {
            _, range, extended, _ in
            let line = String(text[range])
            var full = String(text[extended])
            if line.first == "<", line.last == ">" {
                block = String(line.dropFirst().dropLast())
                counts[block, default: 0] += 1
            } else if let match = token.firstMatch(
                in: line, range: NSRange(location: 0, length: (line as NSString).length)),
                let value = Range(match.range(at: 2), in: full), let prefix = line.split(separator: "=").first
            {
                let key =
                    block + "." + String(counts[block] ?? 0) + "."
                    + String(prefix).trimmingCharacters(in: .whitespaces)
                if let x = changes[key] {
                    if !used.insert(key).inserted {
                        duplicate = true
                        return
                    }
                    full.replaceSubrange(
                        value, with: String(format: "%.4f", locale: Locale(identifier: "en_US_POSIX"), x))
                }
            }
            out += full
        }
        guard !duplicate, Set(changes.keys) == used, abs(out.utf8.count - data.count) < 1024 else {
            throw Problem("variant_identity", "Unsupported or ambiguous Alchemy fields.")
        }
        return Data(out.utf8)
    }
    static func vital(_ data: Data, changes: [String: Double]) throws -> Data {
        guard let text = String(data: data, encoding: .utf8), Data(text.utf8) == data else {
            throw Problem("variant_format", "This Vital preset is not lossless UTF-8.")
        }
        // Avoid reserializing the source, including high precision values and
        // large embedded sample payloads. Match only unique literal numeric keys.
        let token = try NSRegularExpression(
            pattern: #""([a-z0-9_]+)"\s*:\s*(-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)(?=\s*[,}])"#)
        let input = text as NSString
        var edits = [(NSRange, String)]()
        var used = Set<String>()
        for match in token.matches(in: text, range: NSRange(location: 0, length: input.length)) {
            let key = input.substring(with: match.range(at: 1))
            if let value = changes[key] {
                guard used.insert(key).inserted else { throw Problem("variant_identity", "Repeated Vital field.") }
                edits.append((match.range(at: 2), String(value)))
            }
        }
        guard used.count == changes.count else {
            throw Problem("variant_identity", "Could not identify every requested Vital field.")
        }
        let result = NSMutableString(string: text)
        for (range, value) in edits.reversed() { result.replaceCharacters(in: range, with: value) }
        return Data((result as String).utf8)
    }
    static func handle(_ a: Obj) throws -> Obj {
        let name = try SynthName(a)
        let source = SynthCatalog.presets(name, app: Session.appURL).filter { $0.str("preset") == a.str("preset") }
        guard name != .retro, source.count == 1, let row = source.first, !row.flag("system") else {
            throw Problem("variant_preset", "Select one non-system Alchemy or Vital preset token.")
        }
        let original = try SynthPresetInspection(name, row: row)
        let op = try a.require("action")
        let controls = original.values.keys.sorted().compactMap { key -> Obj? in
            guard let r = limits(name, key), let old = original.values[key], r.contains(old) else { return nil }
            return [
                "field": key, "name": original.labels[key] ?? key, "raw": old, "min": r.lowerBound,
                "max": r.upperBound, "modulated": original.modulated.contains(key),
            ]
        }
        let meta: Obj = [
            "source": original.metadata,
            "scope":
                "Raw base settings only. The source is never opened in an audio host. Existing modulation, samples and author metadata are retained.",
        ]
        if op == "fields" { return SynthCatalog.select(controls, a, collection: "fields", base: meta) }
        guard ["preview", "export"].contains(op), let rows = a["changes"] as? [Obj], (1...32).contains(rows.count)
        else { throw Problem("variant_edits", "Provide 1–32 specific fields with expected original values.") }
        var edits = [String: Double]()
        for row in rows {
            let field = try row.require("field")
            guard let x = row.number("raw"), let range = limits(name, field), range.contains(x),
                let y = original.values[field],
                range.contains(y), y == row.number("expected"), x != y, edits[field] == nil,
                name != .alchemy || abs(x * 10000 - (x * 10000).rounded()) < 1e-8,
                (!field.hasSuffix("_voices") && !field.hasSuffix("_transpose") && field != "polyphony")
                    || x.rounded() == x
            else {
                throw Problem(
                    "variant_range",
                    "Use a unique supported field, exact expected value and a different target within the reported limits. Alchemy accepts four decimal places.",
                    ["field": field])
            }
            edits[field] = x
        }
        let bytes =
            name == .alchemy
            ? try alchemy(original.contents, changes: edits) : try vital(original.contents, changes: edits)
        let digest = VitalWorkbench.sha(bytes)
        var probe = original
        probe.modulated = []
        probe.values = [:]
        probe.labels = [:]
        probe.macros = []
        if name == .alchemy { try probe.parseAlchemy(bytes) } else { try probe.parseVital(bytes) }
        guard probe.values == original.values.merging(edits, uniquingKeysWith: { _, new in new }),
            probe.modulated == original.modulated
        else {
            throw Problem("variant_roundtrip", "The edited preset did not match the requested field changes.")
        }
        let title = try a.require("name")
        guard title.utf8.count <= 90, !title.hasPrefix("."),
            title.trimmingCharacters(in: .whitespacesAndNewlines) == title,
            !title.unicodeScalars.contains(where: {
                "/\\:".unicodeScalars.contains($0) || CharacterSet.controlCharacters.contains($0)
            })
        else {
            throw Problem("variant_name", "Use a short preset filename without an extension or separators.")
        }
        let path = try a.require("directory")
        let root = URL(fileURLWithPath: path, isDirectory: true).standardizedFileURL
        let parent = root.deletingLastPathComponent().resolvingSymlinksInPath()
        let folder = parent.appendingPathComponent(root.lastPathComponent, isDirectory: true)
        guard path.hasPrefix("/"), !root.lastPathComponent.hasPrefix("."),
            !folder.pathComponents.contains(where: {
                ["logicx", "app", "vst", "vst3", "component", "bundle", "patch", "plugin", "framework", "band"]
                    .contains(($0 as NSString).pathExtension.lowercased())
            }),
            (try? parent.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true,
            !fm.fileExists(atPath: folder.path)
        else { throw Problem("variant_directory", "Use a new folder outside bundles with an existing parent.") }
        let file = folder.appendingPathComponent(title + "." + name.suffix)
        let plan = "patch_" + hashKey(original.digest, original.preset, digest, file.path)
        let report = meta.merging([
            "plan": plan, "changes": rows, "file": file.path, "sha256": digest, "loaded": false,
        ]) { _, v in v }
        if op == "preview" { return observed(report) }
        guard a.str("plan") == plan, a.flag("confirm"),
            (try SynthPresetInspection(name, row: row)).digest == original.digest
        else {
            throw Problem("variant_stale", "Recheck the source, exact target and plan before exporting.")
        }
        Dispatch.mark("new preset directory")
        try fm.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        try bytes.write(to: file, options: .withoutOverwriting)
        let installed = try SynthPresetInspection(name, row: ["name": title, "preset": "new", "path": file.path])
        guard installed.digest == digest, installed.values == probe.values else {
            throw Problem("variant_readback", "Review the new preset copy.")
        }
        return verified(
            report,
            "Wrote and reparsed a new preset. The original and Logic session were not modified. Host loading and external media availability remain unverified."
        )
    }
}
