import CryptoKit
import Foundation

/// Read a bounded set of public, local preset fields without ever feeding an
/// arbitrary file to an AU. In particular, no sample path in a preset is opened.
struct SynthPresetInspection {
    let profile: SynthName
    let preset: String
    let fileName: String
    let digest: String
    let contents: Data
    var version = ""
    var macros = [Obj]()
    var values = [String: Double]()
    var labels = [String: String]()
    var modulated = Set<String>()
    var routes: Int?
    var metadata: Obj {
        compact([
            "preset": preset, "name": fileName, "sha256": digest, "formatVersion": version.isEmpty ? nil : version,
            "macros": macros, "numericFields": values.count, "activeRoutingEntries": routes,
        ])
    }

    init(_ profile: SynthName, row: Obj) throws {
        self.profile = profile
        preset = row.str("preset")
        fileName = row.str("name")
        let path = URL(fileURLWithPath: try row.require("path"))
        let props = try path.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
        let limit = (profile == .vital ? 32 : 8) * 1024 * 1024
        guard props.isRegularFile == true, props.isSymbolicLink != true,
            path.pathExtension.lowercased() == profile.suffix,
            let size = props.fileSize, (1...limit).contains(size)
        else {
            throw Problem(
                "preset_file",
                "Choose a regular preset from this catalog. Limits are 32 MiB for Vital and 8 MiB for Logic.")
        }
        let file = try FileHandle(forReadingFrom: path)
        defer { try? file.close() }
        guard let bytes = try file.read(upToCount: size + 1), bytes.count == size else {
            throw Problem("preset_changed", "This preset changed during inspection.")
        }
        contents = bytes
        digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        switch profile {
        case .alchemy: try parseAlchemy(bytes)
        case .vital: try parseVital(bytes)
        case .retro: break
        }
    }
    mutating func parseVital(_ bytes: Data) throws {
        var data = bytes
        while data.last == 0 { data.removeLast() }
        guard let json = try? JSONSerialization.jsonObject(with: data) as? Obj,
            let settings = json["settings"] as? Obj, settings.count < 16000, !json.str("synth_version").isEmpty
        else {
            throw Problem("preset_format", "No supported Vital preset metadata.")
        }
        version = String(json.str("synth_version").prefix(40))
        for i in 1...4 {
            let label = String(json.str("macro\(i)").prefix(90))
            if !label.isEmpty { macros.append(["slot": i, "name": label]) }
        }
        routes =
            (settings["modulations"] as? [Obj])?.filter {
                !$0.str("source").isEmpty && !$0.str("destination").isEmpty
            }.count
        for (key, raw) in settings {
            guard key.utf8.count <= 100, key.range(of: #"^[A-Za-z0-9_]+$"#, options: .regularExpression) != nil,
                let n = raw as? NSNumber, n.doubleValue.isFinite
            else { continue }
            values[key] = n.doubleValue
            labels[key] = key.replacingOccurrences(of: "_", with: " ")
        }
    }
    mutating func parseAlchemy(_ bytes: Data) throws {
        let text = String(decoding: bytes, as: UTF8.self)
        guard text.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("<alchemypreset>") else {
            throw Problem("preset_format", "No Alchemy preset header.")
        }
        let allowed: [String: [String: String]] = [
            "filters": [
                "F1On": "Filter 1 On", "F1Cut": "Filter 1 Cutoff", "F1Res": "Filter 1 Resonance",
                "F1Drive": "Filter 1 Drive", "F1FxMix": "Filter 1 FX Mix",
                "F2On": "Filter 2 On", "F2Cut": "Filter 2 Cutoff", "F2Res": "Filter 2 Resonance",
                "F2Drive": "Filter 2 Drive", "F2FxMix": "Filter 2 FX Mix", "FSerMix": "Filter Routing",
            ],
            "master": [
                "Volume": "Volume", "Pan": "Pan", "Amp": "Amplitude", "TuneCrs": "Coarse Tune",
                "TuneFine": "Fine Tune", "Porto": "Glide", "NmVoices": "Voices",
            ],
            "source": [
                "SOn": "On", "SAdOn": "Additive", "SVAOn": "Virtual Analog", "SGrOn": "Granular", "SSpOn": "Spectral",
                "SNsOn": "Noise", "SVAVol": "VA Level", "SVAUnis": "Unison", "SF1Cut": "Filter 1 Cutoff",
                "SF2Cut": "Filter 2 Cutoff", "SF3Cut": "Filter 3 Cutoff",
            ],
            "ahdsr": [
                "AhdAttck": "Attack", "AhdHold": "Hold", "AhdDecay": "Decay", "AhdSustn": "Sustain",
                "AhdRelse": "Release",
            ],
            "lfo": [
                "LfoSync": "Sync", "LfoRate": "Rate", "LfoAttck": "Attack", "LfoDelay": "Delay", "LfoPhase": "Phase",
            ],
        ]
        var counts = [String: Int]()
        var block = ""
        var occurrence = 0
        for line in text.split(whereSeparator: { $0.isNewline }) {
            guard let first = line.first, !first.isWhitespace else { continue }
            if first == "<", line.last == ">" {
                block = String(line.dropFirst().dropLast())
                counts[block, default: 0] += 1
                occurrence = counts[block] ?? 0
                continue
            }
            guard line.count <= 2048, let split = line.firstIndex(of: "=") else { continue }
            let key = line[..<split].trimmingCharacters(in: .whitespaces)
            let val = line[line.index(after: split)...].trimmingCharacters(in: .whitespaces)
            if block == "alchemypreset", key == "Version" { version = String(val.prefix(18)) }
            if block == "perform", key.hasPrefix("Cont"), key.hasSuffix("Lbl"),
                let index = Int(key.dropFirst(4).dropLast(3)), (1...8).contains(index),
                !val.isEmpty, !macros.contains(where: { $0.int("slot") == index })
            {
                macros.append(["slot": index, "name": String(val.prefix(90))])
            }
            guard let name = allowed[block]?[key], occurrence <= 64 else { continue }
            let parts = val.split(whereSeparator: { $0.isWhitespace })
            guard let first = parts.first, let value = Double(first), value.isFinite else { continue }
            let field = "\(block).\(occurrence).\(key)"
            if values[field] != nil { continue }
            values[field] = value
            let group = ["source", "lfo", "ahdsr"].contains(block) ? "\(block.uppercased()) \(occurrence) " : ""
            labels[field] = group + name
            if parts.count >= 3, let n = Int(parts[2]), n > 0 { modulated.insert(field) }
        }
        guard !version.isEmpty else { throw Problem("preset_format", "No Alchemy version in header.") }
    }
    func report(_ args: Obj, other: SynthPresetInspection? = nil) -> Obj {
        let sameVersion = other.map { $0.version == version } ?? true
        var info: Obj = [
            "instrument": profile.rawValue, "source": metadata,
            "scope": profile == .retro
                ? "File fingerprint only. Retro Synth binary values are not decoded."
                : "Stored numeric settings only. No effective modulation, sample contents, conversion to display units or live plug-in values inferred. No preset loaded."
                ,
        ]
        if let other {
            info["other"] = other.metadata
            info["identicalFiles"] = other.digest == digest
            info["sameFormatVersion"] = sameVersion
        }
        let all = Set(values.keys).union(other.map { Set($0.values.keys) } ?? [])
        let items = all.sorted().compactMap { key -> Obj? in
            let x = values[key]
            let y = other?.values[key]
            if other != nil && x == y && modulated.contains(key) == other?.modulated.contains(key) { return nil }
            var row = compact(["field": key, "name": labels[key] ?? other?.labels[key], "raw": x])
            if profile == .alchemy { row["modulated"] = modulated.contains(key) }
            if let other {
                row["otherRaw"] = y
                if profile == .alchemy { row["otherModulated"] = other.modulated.contains(key) }
                if sameVersion, let x, let y, (y - x).isFinite { row["rawDelta"] = y - x }
            }
            return row
        }
        return SynthCatalog.select(items, args, collection: other == nil ? "settings" : "differences", base: info)
    }
    static func inspect(_ name: SynthName, _ args: Obj, app: URL?) throws -> Obj {
        let files = SynthCatalog.presets(name, app: app)
        func lookup(_ field: String) throws -> SynthPresetInspection {
            let ref = try args.require(field)
            let hits = files.filter { $0.str("preset") == ref }
            guard hits.count == 1, let file = hits.first else {
                throw Problem("preset_missing", "Choose a fresh preset token from this instrument's list.")
            }
            return try SynthPresetInspection(name, row: file)
        }
        let a = try lookup("preset")
        let b = args.str("action") == "comparePresets" ? try lookup("otherPreset") : nil
        return a.report(args, other: b)
    }
}
