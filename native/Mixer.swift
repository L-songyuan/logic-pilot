import AppKit

struct Strip {
    let row: Element, w: Window, index: Int, ref: String, name: String
    static func readName(_ el: Element) -> String {
        let field = el.children.first {
            $0.role == "AXTextField" && matches($0.desc, ["名称", "Name", "Channel Strip Name"])
        }
        if let label = field?.value as? String, !label.isEmpty { return label }
        return el.desc
    }
    static func numericPlaceholder(_ label: String) -> Bool {
        label.range(of: #"^\d+\s+\d+\s+\d+$"#, options: .regularExpression) != nil
    }
    struct Slot {
        let el: Element, label: String, kind: String, occupied: Bool
        let buttons: [Element]
        var by: Element? { buttons.first { matches($0.desc, ["旁通", "Bypass"]) } }
        var open: Element? { buttons.first { matches($0.desc, ["打开", "Open"]) } }
        var list: Element? { buttons.first { matches($0.desc, ["列表", "List", "Menu"]) } }
        var route: String { el.route.map(String.init).joined(separator: ".") }
        var ambiguous: Bool {
            occupied
                && matches(
                    label,
                    [
                        "音频插件", "Audio plug-in", "Audio FX", "MIDI 插件", "MIDI plug-in", "发送按钮", "Send button", "发送",
                        "Send",
                    ])
        }
    }
    var slots: [Slot] {
        var parts = [Slot]()
        let nodes = row.children
        let knobs = nodes.filter { $0.role == "AXSlider" && matches($0.desc, ["发送旋钮", "Send Knob", "Send level"]) }
        for e in nodes {
            let a = e.batch(["AXRole", "AXDescription", "AXHelp"])
            let name = a.str("AXDescription")
            let help = norm(a.str("AXHelp"))
            if a.str("AXRole") == "AXGroup" {
                var sub = e.children
                if sub.contains(where: { matches($0.desc, ["旁通", "Bypass"]) }) {
                    let isInstrument = matches(name, ["输入", "Input", "Instrument", "乐器"])
                    if !sub.contains(where: { matches($0.desc, ["打开", "Open"]) }), let box = e.frame {
                        let candidates = knobs.filter { abs(($0.frame?.midY ?? -1000) - box.midY) <= 3 }
                        if candidates.count == 1 { sub.append(candidates[0]) }
                    }
                    let isSend = sub.contains(where: { $0.role == "AXSlider" })
                    let isMidi = help.contains("midi")
                    let kind = isInstrument ? "instrument" : isSend ? "send" : isMidi ? "midi" : "insert"
                    parts.append(Slot(el: e, label: name, kind: kind, occupied: true, buttons: sub))
                } else if sub.contains(where: { matches($0.desc, ["自动化", "Automation"]) }) {
                    parts.append(Slot(el: e, label: name, kind: "automation", occupied: true, buttons: sub))
                }
            } else if ["AXButton", "AXPopUpButton"].contains(a.str("AXRole")) {
                var kind: String?
                if matches(name, ["音频插件", "Audio plug-in", "Audio plug-ins", "Audio FX"]) || help.hasPrefix("音频效果插槽")
                    || help.hasPrefix("audioeffectslot")
                {
                    kind = "insert"
                } else if matches(name, ["MIDI 插件", "MIDI plug-in", "MIDI FX"]) || help.hasPrefix("midi效果插槽") {
                    kind = "midi"
                } else if matches(name, ["发送按钮", "Send button", "Send"]) || help.hasPrefix("发送插槽")
                    || help.hasPrefix("sendslot")
                {
                    kind = "send"
                } else if help.hasPrefix("输出插槽") || help.hasPrefix("outputslot") {
                    kind = "output"
                } else if help.hasPrefix("输入插槽") || help.hasPrefix("inputslot") {
                    kind = "input"
                } else if matches(name, ["设置", "Setting", "Settings"]) {
                    kind = "setting"
                } else if matches(name, ["组", "Group"]) {
                    kind = "group"
                }
                if let kind = kind {
                    parts.append(Slot(el: e, label: name, kind: kind, occupied: false, buttons: []))
                }
            }
        }
        return parts.sorted { a, b in
            if a.kind != b.kind { return a.kind < b.kind }
            return (a.el.frame?.minY ?? 0) < (b.el.frame?.minY ?? 0)
        }
    }
    func identifiedSlots() -> [(id: String, slot: Slot)] {
        let list = slots
        let chain = hashKey(ref, list.map { "\($0.kind)|\($0.label)|\($0.route)" }.joined(separator: "\u{1f}"))
        return list.map { ("s_" + hashKey(chain, $0.route), $0) }
    }
    func summary(detail: Bool) -> Obj {
        var d: Obj = ["strip": ref, "index": index, "name": name]
        var entries = [Obj]()
        var ordinals = [String: Int]()
        for item in identifiedSlots() {
            let s = item.slot
            ordinals[s.kind, default: 0] += 1
            var meta = compact([
                "slot": item.id, "kind": s.kind, "label": s.label, "ordinal": ordinals[s.kind],
                "occupied": ["insert", "instrument", "midi", "send"].contains(s.kind) ? s.occupied : nil,
                "bypass": s.ambiguous ? nil : s.by?.number.map { $0 != 0 },
                "identityMissing": s.ambiguous ? true : nil,
            ])
            if let level = s.buttons.first(where: { $0.role == "AXSlider" }) { meta["level"] = level.vd }
            if detail {
                meta["element"] = s.el.toItem(w)
                meta["children"] = s.buttons.map { $0.toItem(w) }
            }
            entries.append(meta)
        }
        d["slots"] = entries
        if entries.contains(where: { $0.flag("identityMissing") }) {
            d["warning"] =
                "Logic exposed generic slot names. Bypass is unknown. Track-header controls remain available."
        }
        for e in row.children {
            let name = e.desc
            if matches(name, ["音量推子", "Volume Fader", "Volume"]) {
                d["volume"] = e.vd
                d["volumeDb"] = faderDB(e)
            }
            if matches(name, ["声像", "Pan", "Balance", "平衡"]) { d["pan"] = e.number }
            if matches(name, ["静音", "Mute"]) { d["muteDisplay"] = e.value }
            if matches(name, ["独奏", "Solo"]) { d["soloDisplay"] = e.value }
            if matches(name, ["峰值电平指示器", "Peak Level Indicator"]) { d["peakDisplay"] = e.title }
        }
        if detail {
            d["ref"] = row.toItem(w).str("ref")
            d["controls"] = row.children.map { $0.toItem(w) }
        }
        return d
    }
}

struct Mixer {
    let strips: [Strip]
    init(_ w: Window) throws {
        let candidates = w.element.children.filter { $0.role == "AXGroup" && matches($0.desc, ["混音器", "Mixer"]) }
        let main = candidates.flatMap(\.children).filter {
            $0.role == "AXLayoutArea" && matches($0.desc, ["混音器", "Mixer"])
        }
        guard main.count == 1, let area = main.first else {
            throw Problem(
                "mixer_hidden", "Open the main window's Mixer with logic_transport panel mixer enabled=true first.")
        }
        let rows = area.children.filter { $0.role == "AXLayoutItem" }
        let names = rows.map { Strip.readName($0) }
        let identity = zip(names, rows).map { $0 + "|" + $1.desc }
        let stamp = hashKey(w.projectRef, identity.joined(separator: "\u{1f}"))
        strips = rows.enumerated().map { i, e in
            Strip(row: e, w: w, index: i + 1, ref: "mx_" + hashKey(stamp, String(i), names[i]), name: names[i])
        }
    }
}
extension Session {
    func mixer(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        let read = action == "list"
        let w = read ? try tracksWindow() : try allowProjectWrite(args, stopRequired: true)
        let mixer = try Mixer(w)
        let filtered = mixer.strips.filter {
            (args.str("strip").isEmpty || $0.ref == args.str("strip"))
                && (!read || args.str("query").isEmpty || norm($0.name).contains(norm(args.str("query"))))
        }
        if read {
            let limit = max(1, min(args.flag("detail") ? 2 : 50, args.int("limit", 10)))
            let offset = max(0, args.int("offset"))
            return observed([
                "project": w.projectRef, "total": mixer.strips.count, "matched": filtered.count, "offset": offset,
                "strips": filtered.dropFirst(offset).prefix(limit).map { $0.summary(detail: args.flag("detail")) },
                "scope":
                    "Main mixer view. Slot ordinals are per kind, top to bottom. Inspect an ambiguous occupied slot before changing it.",
            ])
        }
        guard !args.str("strip").isEmpty, filtered.count == 1, let strip = filtered.first else {
            throw Problem("stale_strip", "Refresh mixer strip references.")
        }
        func validate() throws {
            try checkAccess()
            guard Strip.readName(strip.row) == strip.name, !Strip.numericPlaceholder(strip.name),
                w.projectRef == args.str("project")
            else { throw Problem("strip_changed", "Channel strip identity changed.") }
        }
        try validate()
        if action == "volume" || action == "pan" {
            let labels = action == "volume" ? ["音量推子", "Volume Fader", "Volume"] : ["声像", "Pan", "Balance", "平衡"]
            guard let c = strip.row.children.first(where: { $0.role == "AXSlider" && matches($0.desc, labels) }),
                let value = args.number("value")
            else { throw Problem("missing_control", "Missing fader, pan control or value.") }
            if action == "pan" && (!(-64...63).contains(value) || value.rounded() != value) {
                throw Problem("range", "Pan requires an integer -64…63.")
            }
            return try adjustSlider(
                c, target: value, volume: action == "volume", tolerance: action == "volume" ? 0.051 : 0,
                validate: validate)
        }
        guard let s = strip.identifiedSlots().first(where: { $0.id == args.str("slot") })?.slot else {
            throw Problem("stale_slot", "Slot or plug-in chain changed. Re-list the intended strip.")
        }
        if s.ambiguous && !["options"].contains(action) {
            throw Problem(
                "unknown_slot",
                "Logic only exposed a generic slot label. No change was sent. Inspect a visible, identified editor or use a track-level control."
            )
        }
        let base: Obj = ["stripName": strip.name, "label": s.label, "kind": s.kind]
        switch action {
        case "open":
            guard let button = s.open else {
                throw Problem("no_editor", "Choose a populated plug-in slot with an editor.")
            }
            try button.action()
            let editor = waitFor(1.8, step: 80) { () -> Window? in
                self.refresh()
                guard let ew = self.front, let plugin = ew.pluginName, ew.title == strip.name,
                    s.kind == "instrument" || norm(plugin) == norm(s.label)
                else { return nil }
                return ew
            }
            if let editor = editor {
                return verified(
                    ["window": editor.key, "plugin": editor.pluginName ?? "", "stripName": editor.title],
                    "Editor title and strip match the open request. Use logic_plugins parameters.")
            }
            return sent(["target": base, "after": overview()], "Could not confirm the editor identity.")
        case "bypass", "automation":
            let control =
                action == "bypass" ? s.by : s.buttons.first(where: { matches($0.desc, ["自动化", "Automation"]) })
            guard let c = control, let n = c.number, args["enabled"] is Bool else {
                throw Problem("no_switch", "Provide a matching switch and enabled.")
            }
            let target = args.flag("enabled")
            if (n != 0) != target {
                try c.action()
                ms(130)
            }
            try validate()
            let d = compact(["slot": base, "before": n != 0, "after": c.number.map { $0 != 0 }])
            return c.number == (target ? 1 : 0)
                ? verified(d, "Mixer switch state read back.") : sent(d, "Inspect switch.")
        case "level":
            guard let e = s.buttons.first(where: { $0.role == "AXSlider" }), let v = args.number("value") else {
                throw Problem("no_send", "Choose a send with a visible level slider.")
            }
            return try adjustSlider(e, target: v, volume: true, tolerance: 0.11, validate: validate)
        case "options", "choose":
            guard let el = s.occupied ? s.list : s.el else {
                throw Problem("slot_menu_missing", "No accessible menu control for that slot.")
            }
            if action == "choose" && (!args.flag("confirm") || args.strings("path").isEmpty) {
                throw Problem(
                    "confirmation_required", "Inspect options then set confirm=true with the full menu path.")
            }
            let targetOrdinal = strip.slots.filter { $0.kind == s.kind }.firstIndex { $0.route == s.route }
            let popup = try triggerPopup(el, context: false)
            var cancel = true
            defer { if cancel { try? popup.action("AXCancel") } }
            if action == "options" { return optionList(popup, args) }
            let item = try choose(popup, path: args.strings("path"))
            cancel = false
            ms(420)
            refresh()
            let current = try? Mixer(w).strips.first { $0.index == strip.index && $0.name == strip.name }
            let d = compact([
                "slot": base, "chosen": item.path, "updated": current?.summary(detail: false), "front": front?.key,
            ])
            if let current = current {
                let matching = current.slots.filter { $0.kind == s.kind }
                if let expected = args["expectedAfter"] as? String, !expected.isEmpty,
                    let idx = targetOrdinal, matching.indices.contains(idx),
                    norm(matching[idx].label) == norm(expected)
                {
                    return verified(d, "Expected label read back in the same strip and slot ordinal.")
                }
            }
            return sent(d, "Read back the new chain or routing before continuing.")
        default: throw Problem("unknown_action", "Unsupported mixer action.")
        }
    }
}
