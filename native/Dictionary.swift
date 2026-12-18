import AVFoundation
import AudioToolbox
import Foundation

enum UnitDictionary {
    /// Use only units declared by the AU. In particular a generic 0...1
    /// range does not imply a percentage, a logarithmic filter or dB.
    static func physical(_ unit: UInt32, _ raw: Double) -> [String: Double] {
        switch unit {
        case 3: return ["percent": raw, "ratio": raw / 100]
        case 4: return ["s": raw, "ms": raw * 1000]
        case 24: return ["s": raw / 1000, "ms": raw]
        case 8: return ["Hz": raw, "kHz": raw / 1000]
        case 13:
            let linear = pow(10, raw / 20)
            return linear.isFinite ? ["dB": raw, "gain": linear] : ["dB": raw]
        case 14: return raw > 0 ? ["gain": raw, "dB": 20 * log10(raw)] : ["gain": raw]
        case 25: return ["ratio": raw, "percent": raw * 100]
        case 22: return ["BPM": raw]
        case 23: return ["beats": raw]
        default: return [:]
        }
    }
    static func convert(_ unit: UInt32, _ value: Double, _ name: String) throws -> Double {
        guard value.isFinite else { throw Problem("dictionary_bounds", "Nonfinite physical value.") }
        switch (unit, name) {
        case (3, "percent"), (4, "s"), (24, "ms"), (8, "Hz"), (13, "dB"), (14, "gain"), (25, "ratio"), (22, "BPM"),
            (23, "beats"):
            return value
        case (3, "ratio"): return value * 100
        case (25, "percent"): return value / 100
        case (4, "ms"): return value / 1000
        case (24, "s"), (8, "kHz"): return value * 1000
        case (13, "gain") where value > 0: return 20 * log10(value)
        case (14, "dB"): return pow(10, value / 20)
        default:
            throw Problem(
                "dictionary_unit", "Unit conversion does not match the Audio Unit's declared physical dimension.")
        }
    }

    static let effects = [
        "Channel EQ", "Compressor", "Multipressor", "ChromaVerb", "Space Designer", "Stereo Delay", "Tape Delay",
        "Phat FX", "Direction Mixer", "Adaptive Limiter", "Loudness Meter", "Gain", "Limiter", "Alchemy",
        "Retro Synth",
    ]
    // Local resources include instruments, MIDI processors and individual
    // pedal models as well as effects. A resource is not an insert guarantee.
    static func catalogNames(_ app: URL) -> [String] {
        var found = Set(effects)
        let root = app.appendingPathComponent("Contents")
        for (dir, settings) in [
            ("Resources/Plug-In Settings", true), ("Resources/Plug-In Settings Internal", true),
            ("Resources/Library.bundle/Plug-In Settings", true), ("Frameworks/MADSP.framework/Resources", false),
        ] {
            let folder = root.appendingPathComponent(dir)
            let keys: Set<URLResourceKey> = [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey]
            for url
                in (try? FileManager.default.contentsOfDirectory(
                    at: folder, includingPropertiesForKeys: Array(keys), options: [.skipsHiddenFiles])) ?? []
            {
                guard let info = try? url.resourceValues(forKeys: keys), info.isSymbolicLink != true,
                    settings ? info.isDirectory == true : (info.isRegularFile == true && url.pathExtension == "plist")
                else { continue }
                let label = settings ? url.lastPathComponent : url.deletingPathExtension().lastPathComponent
                if !["Info", "version", "RemixMapping", "Wrinkle"].contains(label) && !label.contains("/")
                    && label.utf8.count <= 180
                {
                    found.insert(label)
                }
            }
        }
        return effects + found.subtracting(effects).sorted()
    }
    static func logic(_ name: String, app: URL) throws -> SynthParameterIndex {
        guard catalogNames(app).contains(name) else {
            throw Problem("dictionary_name", "Select a listed Logic effect or instrument.")
        }
        return index(name, app: app)
    }
    private static func index(_ name: String, app: URL) -> SynthParameterIndex {
        func plist(_ path: String) -> Any? {
            let url = app.appendingPathComponent("Contents/" + path)
            guard let n = try? url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey]),
                n.isRegularFile == true, (n.fileSize ?? Int.max) < 16_777_216,
                let data = try? Data(contentsOf: url)
            else { return nil }
            return try? PropertyListSerialization.propertyList(from: data, format: nil)
        }
        let order =
            (plist("Resources/Plug-In Settings/\(name)/CSParameterOrder.plist")
            ?? plist("Resources/Library.bundle/Plug-In Settings/\(name)/CSParameterOrder.plist")) as? Obj ?? [:]
        let layout = plist("Frameworks/MADSP.framework/Resources/\(name).plist") ?? []
        return SynthParameterIndex(identity: name, order: order, layout: layout)
    }
    static func handle(_ a: Obj) throws -> Obj {
        let action = try a.require("action")
        if action == "units" { return audioUnits(a) }
        if action == "presets" {
            let name = try a.require("plugin")
            guard let app = Session.appURL, catalogNames(app).contains(name) else {
                throw Problem("dictionary_name", "Choose a module returned by effects.")
            }
            let music = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Music")
            let roots = [
                ("factory", app.appendingPathComponent("Contents/Resources/Library.bundle/Plug-In Settings")),
                ("logic", app.appendingPathComponent("Contents/Resources/Plug-In Settings")),
                ("library", music.appendingPathComponent("Logic Pro Library.bundle/Plug-In Settings")),
                ("user", music.appendingPathComponent("Audio Music Apps/Plug-In Settings")),
            ].map { ($0.0, $0.1.appendingPathComponent(name)) }
            let rows = SynthCatalog.presetFiles(roots, identity: name, suffixes: ["pst", "aupreset", "acp", "exs"])
            return SynthCatalog.select(
                rows, a, collection: "presets",
                base: [
                    "plugin": name,
                    "scope":
                        "Local preset candidates. Match the selected instrument, format and slot before applying.",
                ])
        }
        if action == "effects" || action == "logic" {
            guard let app = Session.appURL else {
                throw Problem("dictionary_logic", "Logic installation unavailable.")
            }
            if action == "effects" {
                let rows = catalogNames(app).map { name -> Obj in
                    let d = index(name, app: app)
                    return [
                        "name": name, "catalog": d.catalog, "surface": d.surface.count, "editor": d.editor.count,
                        "smart": d.smart.count,
                        "available": !d.surface.isEmpty || !d.editor.isEmpty || !d.smart.isEmpty,
                    ]
                }
                return SynthCatalog.select(rows, a, collection: "effects", base: ["source": "local_logic_catalog"])
            }
            let name = try a.require("plugin")
            let d = try logic(name, app: app)
            let view = a.str("view")
            let rows = view == "smart" ? d.smart : view == "editor" ? d.editor : d.surface
            return SynthCatalog.select(
                rows, a, collection: "parameters",
                base: [
                    "plugin": name, "catalog": d.catalog, "source": "local_logic_catalog",
                    "view": view.isEmpty ? "surface" : view, "inLogic": false, "unnamed": d.unnamed,
                    "scope":
                        "Installed parameter labels and identities only. Do not reuse an address as a preset offset or live automation index.",
                ])
        }
        guard ["probe", "convert"].contains(action), a.flag("confirm"), a.flag("allowLoad") else {
            throw Problem(
                "dictionary_load",
                "Explicit permission required to instantiate a registered AU in a separate process.")
        }
        let id = a.strings("id")
        func code(_ s: String) throws -> UInt32 {
            guard let b = s.data(using: .macOSRoman), b.count == 4 else {
                throw Problem("dictionary_id", "Use the exact three four-character component codes.")
            }
            return b.reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
        }
        guard id.count == 3, ["aumu", "aufx", "aumf", "aumi", "aumx", "augn"].contains(id[0]) else {
            throw Problem(
                "dictionary_type", "Select a registered processor or instrument. No device or network units.")
        }
        let d = try AudioComponentDescription(
            componentType: code(id[0]), componentSubType: code(id[1]), componentManufacturer: code(id[2]),
            componentFlags: 0, componentFlagsMask: 0)
        let matches = AVAudioUnitComponentManager.shared().components(matching: d)
        guard matches.count == 1, let registration = matches.first, registration.name == a.str("plugin"),
            registration.versionString == a.str("version"),
            !registration.name.lowercased().contains("netreceive"),
            !registration.name.lowercased().contains("netsend")
        else {
            throw Problem(
                "dictionary_registration", "The exact component identity, name and version must still match.")
        }
        let loader = VitalHost.Loader()
        AVAudioUnit.instantiate(with: d, options: .loadOutOfProcess) { node, error in loader.receive(node, error) }
        let node = try loader.wait()
        defer { withExtendedLifetime(node) {} }
        let params = node.auAudioUnit.parameterTree?.allParameters ?? []
        guard !params.isEmpty, params.count <= 30000 else {
            throw Problem("dictionary_empty", "This instance exposes no supported parameter tree.")
        }
        let mappings = params.compactMap { p -> Obj? in
            guard p.minValue.isFinite, p.maxValue.isFinite, p.minValue <= p.maxValue else { return nil }
            return compact([
                "address": String(p.address), "identifier": p.identifier, "name": p.displayName,
                "minRaw": p.minValue, "maxRaw": p.maxValue, "unit": p.unit.rawValue, "unitName": p.unitName,
                "writable": p.flags.contains(.flag_IsWritable), "readable": p.flags.contains(.flag_IsReadable),
                "logarithmic": p.flags.contains(.flag_DisplayLogarithmic),
                "choices": p.valueStrings.map { Array($0.prefix(128)) },
            ])
        }
        let data = try JSONSerialization.data(withJSONObject: mappings, options: .sortedKeys)
        let cat = "au_" + hashKey(id.joined(), registration.versionString, data.base64EncodedString())
        var info: Obj = [
            "source": "isolated_audio_unit", "plugin": registration.name, "id": id,
            "version": registration.versionString, "catalog": cat, "inLogic": false, "soundProduced": false,
        ]
        if action == "probe" { return SynthCatalog.select(mappings, a, collection: "parameters", base: info) }
        let targets = params.filter { String($0.address) == a.str("address") }
        guard cat == a.str("catalog"), targets.count == 1, let p = targets.first, p.minValue.isFinite,
            p.maxValue.isFinite, p.maxValue > p.minValue
        else {
            throw Problem("dictionary_stale", "Probe this exact version and choose one address with a usable range.")
        }
        let raw: Float
        if let v = a["physical"] as? Obj {
            guard a["raw"] == nil, a["display"] == nil, let value = v.number("value") else {
                throw Problem("dictionary_value", "Use one input at a time.")
            }
            raw = Float(try convert(p.unit.rawValue, value, v.str("unit")))
        } else if let v = a.number("raw"), a["display"] == nil {
            raw = Float(v)
        } else if let s = a["display"] as? String, !s.isEmpty, a["raw"] == nil,
            p.flags.contains(.flag_ValuesHaveStrings)
        {
            raw = p.value(from: s)
        } else {
            throw Problem("dictionary_value", "Supply raw, or display for an AU with value strings.")
        }
        guard raw.isFinite, raw >= p.minValue, raw <= p.maxValue else {
            throw Problem("dictionary_bounds", "Value outside AU range.")
        }
        var v = raw
        let display = p.string(fromValue: &v)
        if let s = a["display"] as? String, norm(s) != norm(display) {
            throw Problem("dictionary_roundtrip", "AU text did not round-trip. Use a raw value.", ["actual": display])
        }
        info["address"] = String(p.address)
        info["name"] = p.displayName
        info["raw"] = raw
        info["displayAvailable"] = !display.isEmpty
        if !display.isEmpty { info["display"] = display }
        info["unit"] = p.unit.rawValue
        info["physical"] = physical(p.unit.rawValue, Double(raw))
        info["linearFraction"] = (Double(raw) - Double(p.minValue)) / (Double(p.maxValue) - Double(p.minValue))
        return observed(info)
    }
}
