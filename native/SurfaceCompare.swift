import Foundation

/// A control-surface strip can be an aux, an output, a hidden track or a
/// different layer. A selected strip is evidence for a hint only. In particular,
/// never correlate a localized or abbreviated LCD label by its array index.
enum SurfaceComparison {
    static let lifetimeMs = 90_000

    static func freshness(_ info: Obj) -> Obj {
        var out = info
        let age = info.int("feedbackAgeMs", -1)
        out["linkFresh"] = info.flag("paired") && age >= 0 && age < lifetimeMs
        out["feedbackMaxAgeMs"] = lifetimeMs
        return out
    }

    static func agree(_ led: String, _ value: Bool?) -> String {
        guard let value, led == "on" || led == "off" else { return "unknown" }
        return value == (led == "on") ? "match" : "different"
    }

    static func stable(_ a: Obj, _ b: Obj) -> Bool {
        guard a.str("session") == b.str("session"), a.str("bank") == b.str("bank"),
            let left = a["strips"] as? [Obj], let right = b["strips"] as? [Obj],
            left.count == 8, right.count == 8
        else { return false }
        return zip(left, right).allSatisfy { l, r in
            l.int("strip") == r.int("strip") && l.str("lcd") == r.str("lcd")
                && (l["lights"] as? Obj)?.str("select") == (r["lights"] as? Obj)?.str("select")
        }
    }

    /// Some Logic versions pulse mute by alternating note on/off instead of
    /// sending MCU blink velocity. A single packet cannot distinguish the two.
    static func sampled(_ frames: [Obj]) throws -> Obj {
        guard var last = frames.last, frames.count >= 2, frames.allSatisfy({ stable($0, last) }),
            var strips = last["strips"] as? [Obj]
        else {
            throw Problem("comparison_changed", "Session, bank or selection changed while observing the console.")
        }
        func merged(_ entries: [Obj]) -> Obj {
            let keys = Set(entries.flatMap { $0.keys })
            var result = Obj()
            for key in keys {
                let data = Set(entries.map { $0.str(key) })
                result[key] = data.count == 1 ? data.first : "changing"
            }
            return result
        }
        for index in strips.indices {
            strips[index]["lights"] = merged(
                frames.map {
                    (($0["strips"] as? [Obj])?[index]["lights"] as? Obj) ?? [:]
                })
        }
        last["strips"] = strips
        last["lights"] = merged(frames.map { $0["lights"] as? Obj ?? [:] })
        return last
    }

    static func rows(_ info: Obj, headers: [Obj]) -> [Obj] {
        let strips = info["strips"] as? [Obj] ?? []
        let selected = headers.filter { $0.flag("selected") }
        let marked = strips.filter { ($0["lights"] as? Obj)?.str("select") == "on" }
        let usable = info.flag("linkFresh") && info.flag("lcdPresent")
        return strips.map { strip in
            let name = strip.str("lcd")
            let lights = strip["lights"] as? Obj ?? [:]
            let names = headers.filter { $0.str("name") == name }
            let unique =
                !name.isEmpty && name.utf8.count <= 7 && names.count == 1
                && strips.filter { $0.str("lcd") == name }.count == 1
            var row: Obj = ["strip": strip.int("strip"), "lcd": name, "lights": lights, "exactLabel": false]
            guard usable else {
                row["identity"] = "unavailable"
                return row
            }
            if unique, let header = names.first {
                row["identity"] = "unique_label"
                row["exactLabel"] = true
                row["header"] = header
                var switches = [String: String]()
                for k in ["mute", "solo", "arm", "select"] {
                    let field = k == "select" ? "selected" : k
                    switches[k] = agree(lights.str(k), header[field] as? Bool)
                }
                row["comparison"] = switches
            } else {
                let duplicate =
                    !name.isEmpty && (names.count > 1 || strips.filter { $0.str("lcd") == name }.count > 1)
                row["identity"] = name.isEmpty ? "blank" : (duplicate ? "duplicate" : "unmatched")
                if lights.str("select") == "on" && marked.count == 1 && selected.count == 1 && names.isEmpty {
                    row["selectionHint"] = selected[0].str("name")
                }
            }
            return row
        }
    }

    static func read(_ args: Obj, before: Obj) throws -> Obj {
        guard before.flag("active") else {
            throw Problem("offline", "MCU port owner is offline. Reading never starts a port.")
        }
        let s = try Session()
        let w = try args.str("project").isEmpty ? s.tracksWindow() : s.checkProject(args)
        let project = w.projectRef
        guard s.windowsAccessible, s.modalWindow == nil, s.soleSurfaceProject(w) else {
            throw Problem("mcu_projects", "A single, accessible project is required for comparison.")
        }
        let map = try Arrangement(w)
        let labels = Set((before["strips"] as? [Obj] ?? []).map { $0.str("lcd") }.filter { !$0.isEmpty })
        var headers = [Obj]()
        for track in map.tracks {
            let name = track.name
            let selected = track.selected
            if !selected && !labels.contains(name) { continue }
            let controls = track.controls
            var row: Obj = ["name": name, "track": track.ref, "selected": selected]
            for key in ["mute", "solo", "arm"] {
                row[key] = controls[key]?.number.map { $0 != 0 }
            }
            headers.append(row)
        }
        let transport = try? Toolbar(w)
        var bar = [String: Bool]()
        for key in ["play", "record", "cycle", "metronome"] { bar[key] = transport?.toggle(key) }
        bar["save"] = w.element.ref("AXCloseButton")?.bool("AXEdited")
        var frames = [before, try SurfaceService.request(["action": "status"])]
        let start = ProcessInfo.processInfo.systemUptime
        // A little longer than one observed half cycle. No MCU command is sent.
        for _ in 0..<4 {
            ms(245)
            frames.append(try SurfaceService.request(["action": "status"]))
        }
        let elapsed = Int(1000 * (ProcessInfo.processInfo.systemUptime - start))
        s.refresh()
        let latest = try sampled(frames)
        guard s.projectKey == project, s.modalWindow == nil, s.windowsAccessible,
            s.soleSurfaceProject(w), stable(before, latest)
        else {
            throw Problem(
                "comparison_changed",
                "Project, session, bank or switch changed during this read. Inspect fresh state.")
        }
        let values = rows(latest, headers: headers)
        var blockers = [String]()
        if !latest.flag("linkFresh") { blockers.append("feedback") }
        if w.temporaryProject { blockers.append("temporary_project") }
        if !w.main || s.front?.key != w.key { blockers.append("tracks_window") }
        if bar["play"] != false { blockers.append("playback") }
        if bar["record"] != false { blockers.append("recording") }
        if bar["save"] == nil { blockers.append("edited_unknown") }
        if (try? Archive.source(w)).map({ fm.isWritableFile(atPath: $0.path) }) != true {
            blockers.append("writable_package")
        }
        if let focus = s.focus, ["AXTextArea", "AXComboBox", "AXTextField"].contains(focus.role), focus.canSet() {
            blockers.append("text_editing")
        }
        let save = compact([
            "edited": bar["save"], "blockers": blockers, "checkpointChecked": false,
            "scope": "Read-only preflight. An authorized save still requires a fresh backup and a new state check.",
        ])
        let lights = latest["lights"] as? Obj ?? [:]
        var checks = [String: String]()
        if latest.flag("linkFresh") {
            for (k, v) in bar { checks[k] = agree(lights.str(k), v) }
        }
        return observed(
            compact([
                "session": latest["session"], "bank": latest["bank"], "project": project,
                "sampleWindowMs": elapsed, "samples": frames.count, "feedbackAgeMs": latest["feedbackAgeMs"],
                "linkFresh": latest.flag("linkFresh"),
                "savePreflight": save,
                "transport": ["logic": bar, "lights": lights, "comparison": checks] as Obj,
                "strips": values, "exactLabels": values.filter { $0.flag("exactLabel") }.count,
                "headersRead": map.tracks.count, "selectedHeaders": headers.filter { $0.flag("selected") },
                "scope":
                    "Unique exact names among rendered tracks only. A selection hint cannot authorize a write. Mute lights, record-enable lights, track switches and actual audibility or recording are different observations. The save light is compared with the project's edited flag.",
            ]))
    }
}
