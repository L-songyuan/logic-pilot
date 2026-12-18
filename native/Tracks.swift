import AppKit
import Foundation

/// Do not infer project track count from the rendered list. Hidden/folded tracks may be absent.
struct Arrangement {
    let w: Window, header: Element, content: Element?, ruler: Element?
    let tracks: [Track]
    init(_ w: Window) throws {
        self.w = w
        let top = w.element.children.filter { $0.role == "AXGroup" && matches($0.desc, ["轨道", "Tracks", "音轨"]) }
        var header: Element?
        var content: Element?
        var ruler: Element?
        for root in top.isEmpty ? [w.element] : top {
            _ = root.scan(
                depth: 10, limit: 2600,
                descend: { e in
                    !["AXTable", "AXOutline", "AXToolbar", "AXList", "AXLayoutItem", "AXLayoutArea"].contains(e.role)
                        && !matches(e.desc, ["轨道标头", "Tracks header", "Tracks headers", "轨道内容", "Tracks contents"])
                },
                visit: { e in
                    let attr = e.batch(["AXRole", "AXDescription"])
                    let d = attr.str("AXDescription")
                    if attr.str("AXRole") == "AXGroup" {
                        if matches(d, ["轨道标头", "轨道头", "Tracks header", "Track headers", "Tracks headers"]) {
                            header = e
                        } else if matches(d, ["轨道内容", "Tracks contents", "Tracks content"]) {
                            content = e
                        }
                    } else if attr.str("AXRole") == "AXLayoutArea",
                        matches(d, ["轨道时间标尺", "Tracks time ruler", "Tracks ruler"])
                    {
                        ruler = e
                    }
                    return header == nil || content == nil || ruler == nil
                })
        }
        guard let h = header else {
            throw Problem("no_track_headers", "Expose the Tracks area and its track headers in the main window.")
        }
        self.header = h
        self.content = content
        self.ruler = ruler
        let rows = h.children.filter { $0.role == "AXLayoutItem" }
        let signatures = rows.map { trackIdentity($0.desc) }
        let layout = hashKey(w.projectRef, signatures.joined(separator: "\u{1f}"))
        self.tracks = rows.enumerated().map { i, e in
            Track(w: w, row: e, index: i + 1, signature: signatures[i], layout: layout)
        }
    }
    func target(_ args: Obj) throws -> Track {
        let key = args.str("track")
        if !key.isEmpty, let t = tracks.first(where: { $0.ref == key }) {
            if !args.str("expectedName").isEmpty && t.name != args.str("expectedName") {
                throw Problem("track_changed", "Track name no longer matches.")
            }
            return t
        }
        throw Problem(
            "stale_track",
            "Supply the current track token from logic_tracks list. Adding, removing, reordering or renaming invalidates tokens."
        )
    }
    func list(_ args: Obj) -> Obj {
        let offset = max(0, args.int("offset"))
        let limit = max(1, min(300, args.int("limit", 60)))
        let subset = tracks.filter { t in args.str("query").isEmpty || norm(t.name).contains(norm(args.str("query")))
        }
        let page = subset.dropFirst(offset).prefix(limit)
        return observed(
            compact([
                "project": w.projectRef, "rendered": tracks.count, "matched": subset.count,
                "effectiveLimit": limit, "more": offset + page.count < subset.count, "offset": offset,
                "tracks": page.map { $0.summary(details: args.flag("detail")) },
                "nextOffset": offset + page.count < subset.count ? offset + page.count : nil,
                "scope": "Rendered track headers only. Expand stacks and reveal hidden tracks to see their contents.",
            ]))
    }
}

func trackIdentity(_ s: String) -> String {
    if let i = s.lastIndex(where: { "”\"’".contains($0) }) { return String(s[...i]) }
    return s
}

struct Track {
    let w: Window, row: Element, index: Int, signature: String, layout: String
    var ref: String { "t_" + hashKey(layout, String(index), signature) }
    var name: String {
        let s = signature
        if let start = s.firstIndex(where: { "“\"‘".contains($0) }),
            let end = s.lastIndex(where: { "”\"’".contains($0) }), start < end
        {
            return String(s[s.index(after: start)..<end])
        }
        return row.children.first(where: { $0.role == "AXTextField" })?.desc ?? s
    }
    var selected: Bool { row.bool("AXSelected") == true }
    var controls: [String: Element] {
        var out = [String: Element]()
        let labels = [
            "mute": ["静音", "Mute"], "solo": ["独奏", "Solo"],
            "arm": ["录音启用", "录音就绪", "Record Enable", "Record Enabled"],
            "monitor": ["输入监听", "Input Monitoring", "Input Monitor"], "freeze": ["冻结", "Freeze"],
            "protect": ["保护", "Protect"],
            "hide": ["隐藏", "Hide"], "power": ["开/关", "打开/关闭", "On/Off", "On"], "volume": ["音量", "Volume"],
            "automation": ["自动化模式", "Automation Mode"], "automationParameter": ["自动化参数", "Automation Parameter"],
            "pan": ["声像", "Pan", "Balance", "平衡"],
        ]
        for e in row.children {
            let a = e.batch(["AXRole", "AXDescription", "AXValueDescription"])
            let desc = a.str("AXDescription")
            switch a.str("AXRole") {
            case "AXRadioButton": out["select"] = e
            case "AXTextField": if desc == name || out["name"] == nil { out["name"] = e }
            case "AXDisclosureTriangle": out["stack"] = e
            default:
                for (key, choices) in labels where matches(desc, choices) { out[key] = e }
                if a.str("AXRole") == "AXSlider" {
                    let v = a.str("AXValueDescription").lowercased()
                    if v.contains("db") {
                        out["volume"] = e
                    } else if ["声像", "pan", "balance", "平衡"].contains(where: { v.contains($0) }) {
                        out["pan"] = e
                    }
                }
            }
        }
        return out
    }
    func summary(details: Bool = false) -> Obj {
        let cs = controls
        var d: Obj = ["track": ref, "index": index, "name": name, "selected": selected]
        for k in ["mute", "solo", "arm", "monitor", "freeze", "protect", "hide", "power", "stack"] {
            if let n = cs[k]?.number { d[k] = n != 0 }
        }
        if let vol = cs["volume"] {
            d["volume"] = vol.vd
            d["volumeDb"] = faderDB(vol)
        }
        if let pan = cs["pan"] {
            d["panDisplay"] = pan.vd
            if let n = pan.number { d["pan"] = n - 64 }
        }
        d["automation"] = cs["automation"]?.value
        d["automationParameter"] = cs["automationParameter"]?.value
        if details {
            d["row"] = row.toItem(w)
            d["controls"] = cs.mapValues { $0.toItem(w) }
        }
        return d
    }
    func select() throws -> Obj {
        guard let radio = controls["select"] else { throw Problem("select_hidden", "Track focus radio is missing.") }
        if !selected || radio.number != 1 {
            let bound = w.element.at(radio.route) ?? radio
            _ = bound.toItem(w)
            try bound.action()
            ms(120)
        }
        let ok = waitFor(0.8) { selected && radio.number == 1 && trackIdentity(row.desc) == signature ? true : nil }
        if ok == true { return verified(summary(), "Header label, selected flag and focus radio agree.") }
        return sent(summary(), "Track selection not confirmed.")
    }
}

func faderDB(_ el: Element) -> Double? {
    let text = el.vd
    if (text.lowercased().contains("db") || matches(el.desc, ["发送旋钮", "Send Knob", "Send level"]))
        && !text.contains("∞")
    {
        return decimal(text)
    }
    return nil
}

/// A Logic slider can advance a single detent even if AXSetValue receives an absolute target.
/// Monotone stepping never probes by jumping to the track's maximum gain.
func adjustSlider(
    _ el: Element, target: Double, volume: Bool, tolerance: Double = 0.0001,
    validate: () throws -> Void
) throws -> Obj {
    let rawLo = decimal(el.raw("AXMinValue"))
    let rawHi = decimal(el.raw("AXMaxValue"))
    guard el.canSet(), let initial = el.number else { throw Problem("no_slider", "No writable numeric slider.") }
    if volume && (target < -96 || target > 6) {
        throw Problem("unsafe_level", "Choose -96…+6 dB. Use mute for silence.")
    }
    if !volume && (target < (rawLo ?? -.infinity) || target > (rawHi ?? .infinity)) {
        throw Problem("range", "Target outside slider range.")
    }
    func measure() -> Double? {
        if !volume { return el.number }
        if el.vd.contains("∞") { return -1000 }
        return faderDB(el)
    }
    guard var current = measure() else {
        throw Problem("unit_unknown", "Missing readable slider value. Check units.")
    }
    let before = el.vd
    let started = ProcessInfo.processInfo.systemUptime
    var raw = initial
    var steps = 0
    while abs(current - target) > tolerance && steps < 512 && ProcessInfo.processInfo.systemUptime - started < 5 {
        if steps % 8 == 0 { try validate() }
        let previous = current
        let previousRaw = raw
        let inc = current < target
        let next = volume ? raw + (inc ? 1 : -1) : target
        if next < (rawLo ?? -.infinity) || next > (rawHi ?? .infinity) { break }
        if volume && (rawHi ?? 0) > 1_000_000 {
            try el.set(min(rawHi ?? raw + 2048, max(rawLo ?? 0, raw + (inc ? 2048 : -2048))))
        } else {
            try el.set(next)
        }
        steps += 1
        guard let observed = el.number, observed != raw, let value = measure() else { break }
        raw = observed
        current = value
        if (inc && current < previous) || (!inc && current > previous) { break }
        if (inc && current > target) || (!inc && current < target) {
            if abs(previous - target) < abs(current - target) {
                if volume && (rawHi ?? 0) > 1_000_000 { try el.set(previousRaw) } else { try el.set(previousRaw) }
                steps += 1
            }
            break
        }
    }
    try validate()
    let actual = measure()
    let d: Obj = compact([
        "before": before, "beforeRaw": initial, "requested": target, "after": el.vd,
        "actual": actual, "afterRaw": el.number, "tolerance": tolerance, "steps": steps,
        "unit": volume ? "dB" : "native",
    ])
    return abs((actual ?? .infinity) - target) <= tolerance
        ? verified(d, "Live slider readback within stated tolerance.")
        : sent(d, "Nearest observed slider value differs. Inspect before retrying.")
}

extension Session {
    func rename(_ e: Element, from: String, to: String) throws {
        guard !to.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, to.count <= 120,
            !to.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
        else {
            throw Problem("invalid_name", "Use one line of 1–120 characters.")
        }
        if from == to { return }
        let frame = e.frame
        _ = e.toItem(try tracksWindow())
        try e.action()
        ms(110)
        guard
            let field = waitFor(
                0.75, step: 25,
                { () -> Element? in
                    guard let f = self.focus, f.role == "AXTextField", f.canSet(), f.string("AXValue") == from,
                        let a = frame, let b = f.frame, a.insetBy(dx: -45, dy: -22).intersects(b)
                    else { return nil }
                    return f
                })
        else {
            throw Problem(
                "editor_unconfirmed", "Could not match the inline editor to the target name and frame. No text sent.",
                compact([
                    "from": from, "frame": frame?.json, "role": focus?.role, "focusFrame": focus?.frame?.json,
                    "fieldValue": focus?.value,
                ]))
        }
        try checkAccess()
        try field.set(to)
        guard field.string("AXValue") == to, focus?.same(field) == true else {
            throw Problem("name_unconfirmed", "The inline value or focus changed. Check before committing.")
        }
        try field.action("AXConfirm")
    }
    func trackCommand(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        if action == "list" { return try Arrangement(tracksWindow()).list(args) }
        if !ControlMode.interactive && BackgroundSwitch.names.contains(action) { return try backgroundSwitch(args) }
        let w = try allowProjectWrite(args, stopRequired: true)
        let a = try Arrangement(w)
        if action == "create" {
            let types = [
                "audio": ["新音频轨道", "New Audio Track"], "instrument": ["新建软件乐器轨道", "New Software Instrument Track"],
                "midi": ["新外部 MIDI 轨道", "New External MIDI Track"], "dialog": ["新轨道", "New Tracks"],
                "sessionPlayer": ["新建伴奏乐手 SI 轨道", "New Session Player SI Track"],
            ]
            guard let t = types[args.str("kind")] else {
                throw Problem("missing_kind", "Choose audio, instrument, midi, sessionPlayer or dialog.")
            }
            try runMenu(menuNamed([["轨道", "Track"], t]))
            let fresh = waitFor(2.5, step: 90) { () -> Arrangement? in
                self.refresh()
                if self.modalWindow != nil { return nil }
                guard self.projectKey == w.projectRef, let v = try? Arrangement(w), v.tracks.count > a.tracks.count
                else { return nil }
                return v
            }
            if let b = fresh, b.tracks.count == a.tracks.count + 1 {
                let selected = b.tracks.filter { $0.selected }
                let d = compact([
                    "before": a.tracks.count, "after": b.tracks.count, "selected": selected.map { $0.summary() },
                ])
                return verified(d, "One additional rendered header. Check the selected instrument/patch separately.")
            }
            return sent(overview(), "Check the track creation dialog and refresh the list.")
        }
        let t = try a.target(args)
        if !ControlMode.interactive && action == "mute"
            && a.tracks.contains(where: { $0.controls["solo"]?.number == 1 })
        {
            throw Problem("solo_active", "Track mute indications may pulse during Solo. No toggle was sent.")
        }
        let cs = t.controls.mapValues { w.element.at($0.route) ?? $0 }
        func validate() throws {
            try checkAccess()
            guard w.projectRef == args.str("project"), trackIdentity(t.row.desc) == t.signature else {
                throw Problem("target_changed", "The track or project changed during the write.")
            }
        }
        try validate()
        switch action {
        case "select": return try t.select()
        case "rename":
            guard let name = cs["name"] else { throw Problem("missing_name", "Expose the track name.") }
            let new = try args.require("name")
            try rename(name, from: t.name, to: new)
            let r = waitFor(1.3) { () -> Track? in
                guard let f = try? Arrangement(w), f.tracks.count == a.tracks.count, f.tracks[t.index - 1].name == new
                else { return nil }
                return f.tracks[t.index - 1]
            }
            if let r = r {
                return verified(
                    ["previous": t.name, "track": r.summary()],
                    "New name read from the same ordinal. Refresh all track tokens.")
            }
            return sent(["previous": t.name, "requested": new], "Rename is not confirmed.")
        case "volume", "pan":
            guard let el = cs[action], let wanted = args.number("value") else {
                throw Problem(
                    "no_slider", "Provide a numeric value and expand the track header to show this control.")
            }
            if action == "pan" && (!(-64...63).contains(wanted) || wanted.rounded() != wanted) {
                throw Problem("range", "Pan must be an integer from -64 to 63.")
            }
            var d = try adjustSlider(
                el, target: action == "pan" ? wanted + 64 : wanted, volume: action == "volume",
                tolerance: action == "volume" ? 0.051 : 0, validate: validate)
            if action == "pan" {
                d["requestedPan"] = wanted
                d["actualPan"] = el.number.map { $0 - 64 }
            }
            d["track"] = t.ref
            d["name"] = t.name
            return d
        case "mute", "solo", "arm", "monitor", "freeze", "protect", "power", "stack":
            guard let el = cs[action], let n = el.number, args["enabled"] is Bool else {
                throw Problem("control_hidden", "Provide enabled and expose this track header control.")
            }
            let target = args.flag("enabled")
            if ["arm", "monitor", "power", "freeze"].contains(action), !args.flag("confirm") {
                throw Problem(
                    "confirmation_required",
                    "This switch affects recording, monitoring or processing. Set confirm=true.")
            }
            if target != (n != 0) {
                _ = el.toItem(w)
                try el.action()
                ms(110)
            }
            let ok = waitFor(0.9) {
                el.number == (target ? 1 : 0) && trackIdentity(t.row.desc) == t.signature ? true : nil
            }
            let d = compact([
                "name": t.name, "control": action, "before": n != 0, "requested": target,
                "after": el.number.map { $0 != 0 },
            ])
            return ok == true
                ? verified(d, "Same track switch matches the request.") : sent(d, "Track state not confirmed.")
        default: throw Problem("unknown_action", "Unsupported track action.")
        }
    }
}
