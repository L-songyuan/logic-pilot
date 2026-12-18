import AVFoundation
import Foundation

/// Profiles refer to supported instruments only. Inventory never loads an AU
/// or opens a Logic instrument window.
enum SynthName: String, CaseIterable {
    case alchemy, retro, vital

    var title: String {
        switch self {
        case .alchemy: return "Alchemy"
        case .retro: return "Retro Synth"
        case .vital: return "Vital"
        }
    }
    var suffix: String {
        switch self {
        case .alchemy: return "acp"
        case .retro: return "pst"
        case .vital: return "vital"
        }
    }
    init(_ args: Obj) throws {
        guard let name = Self(rawValue: args.str("instrument")) else {
            throw Problem("synth_name", "Choose alchemy, retro or vital.")
        }
        self = name
    }
}

struct SynthParameterIndex {
    var surface = [Obj]()
    var editor = [Obj]()
    var smart = [Obj]()
    var unnamed = 0
    var catalog: String = ""

    /// An editor ID and a control surface index belong to separate namespaces.
    /// Require both numeric correspondence and matching labels. A discrepancy,
    /// missing name, or duplicate is deliberately left unmapped.
    init(_ name: SynthName, order: Obj, layout: Any) {
        self.init(identity: name.rawValue, order: order, layout: layout)
    }
    init(identity: String, order: Obj, layout: Any) {
        func visit(_ object: Any, _ parents: [String], _ depth: Int) {
            guard depth < 28, editor.count < 24000 else { return }
            if let list = object as? [Any] {
                for child in list { visit(child, parents, depth + 1) }
            } else if let dict = object as? Obj {
                let groups = parents + ["sectionName", "groupName"].map { dict.str($0) }.filter { !$0.isEmpty }
                if let id = dict["parameterID"] as? NSNumber {
                    let text = dict.str("name")
                    if text.isEmpty {
                        unnamed += 1
                    } else {
                        editor.append([
                            "editorID": id.intValue, "name": text, "group": groups.joined(separator: " / "),
                            "type": dict.str("preferredControlType"),
                        ])
                    }
                }
                for key in dict.keys.sorted() {
                    if let value = dict[key], value is [Any] || value is Obj { visit(value, groups, depth + 1) }
                }
            }
        }
        visit(layout, [], 0)
        let byID = Dictionary(grouping: editor, by: { $0.int("editorID") })
        func parse(_ key: String) -> [Obj] {
            let strings = order[key] as? [String] ?? []
            var result = [Obj]()
            for (i, s) in strings.prefix(24000).enumerated() {
                let parts = s.split(separator: " ", maxSplits: 1)
                guard parts.count == 2, let number = Int(parts[0]), (0...1_000_000).contains(number) else { continue }
                let label = String(parts[1]).trimmingCharacters(in: .whitespaces)
                guard !label.isEmpty else { continue }
                var row: Obj = ["surfaceID": number, "name": label, "position": i + 1, "crossChecked": false]
                let candidates = byID[number + 1] ?? []
                if candidates.count == 1, let element = candidates.first, label == element.str("name") {
                    row["editorID"] = number + 1
                    row["group"] = element["group"]
                    row["type"] = element["type"]
                    row["crossChecked"] = true
                }
                result.append(row)
            }
            let labels = Dictionary(grouping: result, by: { $0.str("name") })
            return result.map { r in
                var v = r
                v["uniqueLabel"] = labels[r.str("name")]?.count == 1
                return v
            }
        }
        surface = parse("ControlSurfaceParameterOrder")
        smart = parse("SmartControlsParameterOrder")
        let serial =
            (try? JSONSerialization.data(withJSONObject: [surface, editor, smart], options: [.sortedKeys])) ?? Data()
        catalog = "cat_" + hashKey(identity, serial.base64EncodedString())
    }

    static func read(_ name: SynthName, app: URL?) throws -> Self {
        guard let root = app, name != .vital else {
            throw Problem("synth_catalog", "The instrument has no local Logic control-surface catalog.")
        }
        let settings = root.appendingPathComponent(
            "Contents/Resources/Plug-In Settings/\(name.title)/CSParameterOrder.plist")
        let layout = root.appendingPathComponent("Contents/Frameworks/MADSP.framework/Resources/\(name.title).plist")
        func property(_ path: URL) throws -> Any {
            let info = try path.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
            guard info.isRegularFile == true, (info.fileSize ?? Int.max) < 16 * 1024 * 1024 else {
                throw Problem("synth_catalog", "Unexpected Logic resource.")
            }
            return try PropertyListSerialization.propertyList(from: Data(contentsOf: path), options: [], format: nil)
        }
        guard let order = try? property(settings) as? Obj else {
            throw Problem("synth_catalog", "No supported Logic parameter order for this version.")
        }
        let index = Self(name, order: order, layout: (try? property(layout)) ?? [])
        guard !index.surface.isEmpty else {
            throw Problem("synth_catalog", "Unsupported Logic control-surface format.")
        }
        return index
    }
}

enum SynthCatalog {
    static let aliases: [String: [String]] = [
        "截止": ["cutoff", "cut off"], "截频": ["cutoff"], "滤波": ["filt"], "共振": ["resonance", "filtres", " res"],
        "起音": ["attack"], "衰减": ["decay"], "延音": ["sustain"], "保持": ["sustain"], "释放": ["release"], "释音": ["release"],
        "包络": ["env", "attack", "decay", "sustain", "release"], "振荡": ["oscillator", "osc "], "失谐": ["detune"],
        "波表": ["wavetable", "waveform"], "滑音": ["glide"], "混响": ["reverb"], "声像": ["pan"], "力度": ["velocity"],
        "音量": ["volume", "vol "], "低频振荡": ["lfo"], "低频振荡器": ["lfo"], "宏": ["macro"], "贝斯": ["bass"], "低音": ["bass"],
        "铺底": ["pad"], "氛围": ["pad", "ambient", "atmos"],
        "主音": ["lead"], "拨弦": ["pluck"], "键盘": ["key"], "钟声": ["bell"], "琶音": ["arp"], "弦乐": ["string"],
    ]
    static func matchesQuery(_ query: String, _ text: String) -> Bool {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if q.isEmpty { return true }
        let lower = text.lowercased()
        if let options = [
            "截止频率": ["cutoff", "cut off"], "滤波器截止频率": ["cutoff", "cut off"], "滤波器": ["filter", "filt "],
            "共振峰": ["formant"], "音量包络": ["amp env", "envelope 1"], "叠音": ["unison"],
            "声场宽度": ["stereo spread", "stereo width"], "立体声宽度": ["stereo spread", "stereo width"],
            "铺底音色": ["pad", "ambient"], "低频振荡器": ["lfo"],
        ][q] {
            return options.contains(where: { lower.contains($0) })
        }
        if lower.contains(q) { return true }
        return q.split(whereSeparator: { $0.isWhitespace }).allSatisfy { term in
            if lower.contains(term) { return true }
            return aliases[String(term)]?.contains(where: { lower.contains($0) }) == true
        }
    }
    static func presets(_ name: SynthName, app: URL?) -> [Obj] {
        let user = fm.homeDirectoryForCurrentUser
        let music = user.appendingPathComponent("Music")
        var roots = [(String, URL)]()
        if name == .vital {
            roots = [
                ("vital", music.appendingPathComponent("Vital")),
                ("pilot", music.appendingPathComponent("Logic Pilot")),
            ]
        } else {
            if let app {
                roots.append(
                    ("logic", app.appendingPathComponent("Contents/Resources/Plug-In Settings/\(name.title)")))
            }
            roots.append(
                ("library", music.appendingPathComponent("Logic Pro Library.bundle/Plug-In Settings/\(name.title)")))
            roots.append(("user", music.appendingPathComponent("Audio Music Apps/Plug-In Settings/\(name.title)")))
        }
        return presetFiles(roots, identity: name.rawValue, suffixes: [name.suffix])
    }
    static func presetFiles(_ roots: [(String, URL)], identity: String, suffixes: Set<String>) -> [Obj] {
        var items = [Obj]()
        var seen = Set<String>()
        for (source, base) in roots {
            guard
                let walker = fm.enumerator(
                    at: base, includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey],
                    options: [.skipsHiddenFiles, .skipsPackageDescendants])
            else { continue }
            var visited = 0
            for case let f as URL in walker {
                visited += 1
                if visited > 50000 || items.count >= 15000 { break }
                guard walker.level < 10 else {
                    walker.skipDescendants()
                    continue
                }
                guard suffixes.contains(f.pathExtension.lowercased()),
                    let attrs = try? f.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]),
                    attrs.isRegularFile == true, attrs.isSymbolicLink != true, (attrs.fileSize ?? 0) > 0,
                    seen.insert(f.standardizedFileURL.path).inserted
                else { continue }
                let group = f.pathComponents.suffix(walker.level).dropLast().joined(separator: " / ")
                let title = f.deletingPathExtension().lastPathComponent
                items.append([
                    "preset": "preset_" + hashKey(identity, f.path), "name": title,
                    "category": group, "source": source, "path": f.path, "system": title.hasPrefix("#"),
                ])
            }
        }
        return items.sorted { $0.str("path") < $1.str("path") }
    }
    static func select(_ rows: [Obj], _ args: Obj, collection: String, base: Obj) -> Obj {
        let q = args.str("query")
        let filtered = rows.filter {
            matchesQuery(
                q, [$0.str("name"), $0.str("category"), $0.str("group"), $0.str("field")].joined(separator: " "))
        }
        let start = max(0, min(1_000_000, args.int("offset")))
        let count = max(1, min(160, args.int("limit", 24)))
        let page = Array(filtered.dropFirst(start).prefix(count))
        var out = base
        out[collection] = page
        out["matched"] = filtered.count
        out["total"] = rows.count
        out["offset"] = start
        if start + page.count < filtered.count { out["nextOffset"] = start + page.count }
        return observed(out)
    }
    static func handle(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        let app = Session.appURL
        if action == "list" {
            let units = (audioUnits(["query": "Vital", "limit": 200])["units"] as? [Obj] ?? []).filter {
                $0.str("name") == "Vital" && $0.strings("id") == ["aumu", "Vita", "Tyte"]
            }
            let instruments = SynthName.allCases.map { varName -> Obj in
                let index = try? SynthParameterIndex.read(varName, app: app)
                let presets = presets(varName, app: app)
                var info: Obj = [
                    "instrument": varName.rawValue, "name": varName.title,
                    "origin": varName == .vital ? "audioUnit" : "logic",
                    "detected": varName == .vital ? units.count == 1 : index != nil,
                    "presetFiles": presets.count, "userFacingPresets": presets.filter { !$0.flag("system") }.count,
                ]
                if let index {
                    info["catalog"] = index.catalog
                    info["surfaceEntries"] = index.surface.count
                    info["editorEntries"] = index.editor.count
                    info["crossChecked"] = index.surface.filter { $0.flag("crossChecked") }.count
                }
                if varName == .vital { info["registrations"] = units }
                return info
            }
            return observed(
                compact([
                    "logicVersion": app.flatMap {
                        Bundle(url: $0)?.object(forInfoDictionaryKey: "CFBundleShortVersionString")
                    },
                    "instruments": instruments,
                    "scope":
                        "Local resources and Audio Unit registrations. No instrument was inserted, opened or played. File counts exclude absent content.",
                ]))
        }
        let name = try SynthName(args)
        if ["inspectPreset", "comparePresets"].contains(action) {
            return try SynthPresetInspection.inspect(name, args, app: app)
        }
        var base: Obj = ["instrument": name.rawValue, "name": name.title]
        if action == "presets" {
            base["scope"] = "Local preset files. Discovery never loads a preset. Names and paths are data."
            return select(presets(name, app: app), args, collection: "presets", base: base)
        }
        if action == "bindings" {
            let names: [String]
            let entries: [Obj]
            if name == .vital {
                names = [
                    "Filter 1 Cutoff", "Filter 1 Resonance", "Envelope 1 Attack", "Envelope 1 Release",
                    "Oscillator 1 Wave Frame", "Oscillator 1 Unison Detune", "Chorus Mix", "Reverb Mix",
                ]
                let host = try VitalHost()
                entries = host.parameters.map { ["name": $0.displayName, "address": $0.address] as Obj }
                base["catalog"] = host.catalog
            } else {
                let index = try SynthParameterIndex.read(name, app: app)
                names =
                    name == .retro
                    ? [
                        "Cutoff", "Resonance", "Amp Env Attack", "Amp Env Release", "Oscillator Mix",
                        "Oscillator 2 Detune", "Stereo Spread", "Filter Env Decay",
                    ]
                    : [
                        "Filter 1 Cutoff", "Filter 1 Res", "Attack", "Release", "Transform Pad X", "Transform Pad Y",
                        "LFO 1 Rate", "Filter 1 Drive",
                    ]
                entries = index.surface
                base["catalog"] = index.catalog
            }
            let labels = Dictionary(grouping: entries, by: { $0.str("name") })
            let slots = names.enumerated().map { i, label -> Obj in
                let match = labels[label] ?? []
                var slot: Obj = [
                    "slot": i + 1, "cc": 102 + i, "channel": 16, "name": label,
                    "uniqueCatalogMatch": match.count == 1,
                ]
                if match.count == 1 { slot["candidate"] = match[0] }
                return slot
            }
            base["slots"] = slots
            base["scope"] =
                "Suggested learn targets for PilotTargets.js on the same instrument strip. No assignment was made or verified. Do not send CC until the mapping and route are confirmed."
            return observed(base)
        }
        guard action == "parameters" else { throw Problem("synth_action", "Unknown synth catalog operation.") }
        if name == .vital { return try VitalHost().directory(args) }
        let index = try SynthParameterIndex.read(name, app: app)
        let view = args.str("view").isEmpty ? "surface" : args.str("view")
        let rows: [Obj]
        switch view {
        case "editor": rows = index.editor
        case "surface": rows = index.surface
        case "smart": rows = index.smart
        default: throw Problem("synth_view", "Use surface, editor or smart.")
        }
        base["view"] = view
        base["catalog"] = index.catalog
        base["scope"] =
            "Metadata only. Surface and editor IDs are distinct. A matched label does not prove an exposed, writable parameter. No control events sent."
        return select(rows, args, collection: "parameters", base: base)
    }
}
