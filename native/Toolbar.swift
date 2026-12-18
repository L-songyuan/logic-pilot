import AppKit
import Foundation

struct Toolbar {
    let controls: [String: Element]
    let values: [String: Element]
    let lcd: Element?
    static let names = [
        "automation": "arrangeAutomation", "flex": "arrangeFlex", "play": "playButton", "record": "recordButton",
        "stop": "stopButton", "cycle": "cycleButton",
        "countIn": "countInButton", "metronome": "metronomeButton", "capture": "captureRecordingButton",
        "mixer": "mixerButton", "library": "libraryButton", "inspector": "inspectorButton",
        "editors": "editorsButton", "smartControls": "smartControlsButton", "quickHelp": "quickHelpButton",
        "toolbar": "toolbarButton", "lists": "listEditorsButton", "notes": "notePadsButton",
        "browsers": "browsersButton",
    ]
    static let fields = [
        "tempo": ["速度", "Tempo", "Tempo (BPM)"], "meter": ["拍号", "Time Signature", "Time signature"],
        "key": ["调号", "Key Signature", "Key"], "mode": ["显示模式", "Display Mode", "LCD Mode"],
    ]
    static let parts = [
        "bar": ["小节", "Bar", "Bars"], "beat": ["节拍", "Beat", "Beats"],
        "division": ["个等份", "等份", "分格", "等分", "Division", "Divisions"], "tick": ["滴答数", "Tick", "Ticks", "格点", "滴答"],
    ]
    init(_ w: Window) throws {
        guard let toolbar = w.element.children.first(where: { $0.role == "AXToolbar" }) else {
            throw Problem("no_toolbar", "Expose the Control Bar in the main Tracks window.")
        }
        var cs = [String: Element]()
        var vs = [String: Element]()
        var foundLCD: Element?
        let nodes = toolbar.all(6, limit: 280) { _ in true }
        for el in nodes {
            let a = el.batch(["AXIdentifier", "AXRole", "AXDescription"])
            let id = a.str("AXIdentifier")
            let desc = a.str("AXDescription")
            if id.hasPrefix("controlBar/") { cs[String(id.dropFirst(11))] = el }
            if a.str("AXRole") == "AXGroup", matches(desc, ["走带控制显示", "Transport Display", "LCD", "Transport LCD"]) {
                foundLCD = el
            }
            if ["AXSlider", "AXPopUpButton", "AXTextField"].contains(a.str("AXRole")) {
                for (k, names) in Self.fields where matches(desc, names) && vs[k] == nil { vs[k] = el }
            }
            if a.str("AXRole") == "AXGroup" {
                let group = [
                    "position": ["播放头位置", "Playhead Position", "Playhead Position (Bars)"],
                    "left": ["左定位符", "Left Locator", "Left Cycle Locator", "左循环定位符"],
                    "right": ["右定位符", "Right Locator", "Right Cycle Locator", "右循环定位符"],
                ]
                let tip = el.string("AXHelp").components(separatedBy: ",").first ?? ""
                for (k, names) in group
                where (matches(desc, names) || (k != "position" && matches(tip, names))) && vs[k] == nil {
                    vs[k] = el
                    for part in el.children where part.role == "AXSlider" {
                        for (name, labels) in Self.parts where matches(part.desc, labels) {
                            vs[k + "." + name] = part
                        }
                    }
                }
            }
        }
        if let group = w.element.children.first(where: { $0.role == "AXGroup" && matches($0.desc, ["轨道", "Tracks"]) })
        {
            let headerButtons = group.all(
                4, limit: 120, descend: { !["AXScrollArea", "AXLayoutItem", "AXSplitGroup"].contains($0.role) },
                { $0.role == "AXCheckBox" })
            for button in headerButtons {
                let help = norm(button.string("AXHelp"))
                if ["显示/隐藏自动化", "show/hideautomation"].contains(where: help.hasPrefix) {
                    cs["arrangeAutomation"] = button
                }
                if ["显示/隐藏flex", "show/hideflex"].contains(where: help.hasPrefix) { cs["arrangeFlex"] = button }
            }
        }
        controls = cs
        values = vs
        lcd = foundLCD
    }
    func control(_ name: String) throws -> Element {
        guard let id = Self.names[name], let el = controls[id] else {
            throw Problem(
                "control_hidden", "Expose \(name) in the Logic control bar or use a live menu.",
                ["visible": controls.keys.sorted()])
        }
        return el
    }
    func toggle(_ name: String) -> Bool? {
        guard let el = try? control(name), let n = el.number else { return nil }
        return n != 0
    }
    func snapshot() -> Obj {
        var state = Obj()
        for (k, el) in values {
            if ["position", "left", "right"].contains(k) {
                let vd = el.vd
                if !vd.isEmpty { state[k] = vd } else if !el.desc.isEmpty { state[k] = el.desc }
            } else {
                state[k] = el.value
            }
        }
        var panels = Obj()
        for name in Self.names.keys {
            if let v = toggle(name) {
                if ["play", "record", "cycle", "countIn", "metronome"].contains(name) {
                    state[name] = v
                } else if !["stop", "capture"].contains(name) {
                    panels[name] = v
                }
            }
        }
        state["panels"] = panels
        return state
    }
    func setToggle(_ name: String, _ target: Bool) throws -> Obj {
        let el = try control(name)
        guard let initial = toggle(name) else { throw Problem("no_readback", "Control state is unavailable.") }
        if initial != target {
            try el.action()
        }
        let observed = waitFor(1.3) { toggle(name) == target ? target : nil }
        let d: Obj = compact([
            "control": name, "before": initial, "requested": target, "after": observed ?? toggle(name),
        ])
        return observed == nil
            ? sent(d, "Control changed or disappeared. Re-read the control bar.")
            : verified(d, "AX toggle matches the requested state.")
    }
    func setPosition(_ args: Obj, group: String = "position") throws -> Obj {
        let bar = args.int("bar")
        let beat = args.int("beat", 1)
        guard (1...9999).contains(bar), (1...64).contains(beat) else {
            throw Problem("bad_position", "Bars and beats start at 1.")
        }
        guard let b = values[group + ".bar"], let t = values[group + ".beat"] else {
            throw Problem("lcd_required", "Choose Beats & Project or a custom LCD with the desired bar/beat fields.")
        }
        if let meter = values["meter"]?.value as? String, let top = Int(meter.split(separator: "/").first ?? ""),
            beat > top
        {
            throw Problem("invalid_beat", "Beat exceeds the current meter.", ["meter": meter])
        }
        let fine = args["division"] != nil || args["tick"] != nil
        if fine {
            guard let d = values[group + ".division"], let k = values[group + ".tick"],
                args.int("division") > 0, args.int("tick") > 0, d.number != nil, k.number != nil,
                d.canSet(), k.canSet()
            else {
                throw Problem(
                    "lcd_precision",
                    "Exact positioning requires both division and tick plus all four readable, writable LCD fields.")
            }
        }
        let before = [Int(b.number ?? 0), Int(t.number ?? 0)]
        // Logic can expose the current value ±1 as the range. Always measure progress.
        func stepTo(_ el: Element, _ target: Int) throws {
            let until = ProcessInfo.processInfo.systemUptime + 4
            var previous = Int(el.number ?? -1)
            for _ in 0..<10000 {
                if previous == target { return }
                guard previous >= 0, ProcessInfo.processInfo.systemUptime < until else { break }
                let lo = Int(decimal(el.raw("AXMinValue")) ?? 0)
                let hi = Int(decimal(el.raw("AXMaxValue")) ?? 9999)
                let next = min(hi, max(lo, target))
                guard next != previous else {
                    throw Problem(
                        "position_boundary",
                        "The visible LCD hit a position limit. Read the playhead and check project end or cycle limits.",
                        ["actual": previous, "requested": target, "availableNow": [lo, hi]])
                }
                try el.set(next)
                ms(8)
                guard let now = el.number, abs(Int(now) - target) < abs(previous - target) else { break }
                previous = Int(now)
            }
            throw Problem(
                "position_unreached", "Position did not converge. Check current meter and LCD.",
                compact(["value": el.number, "wanted": target]))
        }
        try stepTo(b, bar)
        ms(35)
        try stepTo(t, beat)
        if let d = values[group + ".division"], args["division"] != nil { try stepTo(d, args.int("division")) }
        if let tick = values[group + ".tick"], args["tick"] != nil { try stepTo(tick, args.int("tick")) }
        var actual = [Int(b.number ?? -1), Int(t.number ?? -1)]
        var wanted = [bar, beat]
        if fine {
            actual += [Int(values[group + ".division"]?.number ?? -1), Int(values[group + ".tick"]?.number ?? -1)]
            wanted += [args.int("division"), args.int("tick")]
        }
        let d: Obj = [
            "group": group, "before": before, "after": actual, "requested": wanted,
            "precision": fine ? "tick" : "beat",
        ]
        return actual == wanted ? verified(d, "Requested LCD fields read back.") : sent(d, "LCD position differs.")
    }
}

extension Session {
    func transport(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        if action == "get" {
            let w = try tracksWindow()
            var data = try Toolbar(w).snapshot()
            if let clock = try? MusicalClock(w) { data["clock"] = clock.info }
            return observed(data)
        }
        if action == "seekTick" { return try seekTick(args) }
        let isStop = action == "stop"
        let w = try allowProjectWrite(
            args, stopRequired: ["seek", "tempo", "range", "locators", "record"].contains(action),
            allowTransport: isStop)
        let bar = try Toolbar(w)
        switch action {
        case "play", "record":
            if action == "record", !args.flag("confirm") {
                throw Problem("confirmation_required", "Recording needs confirm=true.")
            }
            return try bar.setToggle(action, true)
        case "stop":
            if bar.toggle("play") != false || bar.toggle("record") == true {
                try bar.control("stop").action(stoppingTransport: true)
            }
            let ok = waitFor(1.5) { bar.toggle("play") == false && bar.toggle("record") != true ? true : nil }
            let d = bar.snapshot()
            return ok == true
                ? verified(d, "Play is off, record is not active.") : sent(d, "Transport stop not confirmed.")
        case "cycle", "countIn", "metronome":
            guard args["enabled"] is Bool else { throw Problem("missing_argument", "Provide enabled=true or false.") }
            return try bar.setToggle(action, args.flag("enabled"))
        case "tempo":
            guard let desired = args.number("bpm"), (5...990).contains(desired), let e = bar.values["tempo"] else {
                throw Problem("tempo_unavailable", "A visible tempo LCD and bpm in 5–990 are required.")
            }
            let old = e.number
            if old != desired {
                _ = try adjustSlider(
                    e, target: desired, volume: false, tolerance: 0.005, validate: { try self.checkAccess() })
            }
            let ok = waitFor(1.0) { abs((e.number ?? -1) - desired) < 0.005 ? true : nil }
            let d = compact(["before": old, "after": e.number, "requested": desired])
            return ok == true
                ? verified(d, "Tempo LCD read back in BPM at the current playhead.")
                : sent(d, "Tempo readback differs.")
        case "seek": return try bar.setPosition(args)
        case "range", "locators": return try locators(args, w: w, write: action == "range")
        case "panel":
            let panel = try args.require("panel")
            guard
                [
                    "automation", "flex", "mixer", "library", "inspector", "editors", "smartControls", "quickHelp",
                    "toolbar", "lists", "notes", "browsers",
                ].contains(panel), args["enabled"] is Bool
            else {
                throw Problem("invalid_panel", "Provide a control bar panel and enabled.")
            }
            return try bar.setToggle(panel, args.flag("enabled"))
        default: throw Problem("unknown_action", "Unknown transport action.")
        }
    }
}

extension Session {
    func changeLCD(_ w: Window, to name: String) throws -> Toolbar {
        guard let field = try Toolbar(w).values["mode"] else {
            throw Problem("missing_lcd_mode", "Show the LCD mode control.")
        }
        let m = try triggerPopup(field, context: false)
        var cancel = true
        defer { if cancel { try? m.action("AXCancel") } }
        _ = try choose(m, path: [name])
        cancel = false
        ms(280)
        guard
            let updated = waitFor(
                1.2,
                { () -> Toolbar? in
                    guard let t = try? Toolbar(w), let s = t.values["mode"]?.value as? String, norm(s) == norm(name)
                    else { return nil }
                    if matches(name, ["自定义", "Custom"])
                        && (t.values["left.bar"] == nil || t.values["right.bar"] == nil)
                    {
                        return nil
                    }
                    return t
                })
        else { throw Problem("lcd_unconfirmed", "The LCD did not reach the selected display mode.") }
        return updated
    }
    func locators(_ args: Obj, w: Window, write: Bool) throws -> Obj {
        var bar = try Toolbar(w)
        let initial = bar.values["mode"]?.value as? String ?? ""
        let start = args.int("start")
        let end = args.int("end")
        if write && (start < 1 || end <= start || end > 9999) {
            throw Problem("bad_range", "Use inclusive start and exclusive end bars with end > start.")
        }
        let switchNeeded = bar.values["left.bar"] == nil || bar.values["right.bar"] == nil
        if switchNeeded && !ControlMode.interactive { return try rulerRange(args, w: w, write: write) }
        if switchNeeded && (!args.flag("temporaryLCD") || initial.isEmpty) {
            throw Problem(
                "custom_lcd_required",
                "Pass temporaryLCD=true to switch to Custom temporarily and restore the original mode, or show left/right locators in the LCD."
            )
        }
        if switchNeeded {
            bar = try changeLCD(
                w, to: root.ref("AXMenuBar")?.children.dropFirst(2).first?.title == "文件" ? "自定义" : "Custom")
        }
        var answer: Obj
        do {
            func pair(_ toolbar: Toolbar) throws -> [[Int]] {
                try ["left", "right"].map { side in
                    try ["bar", "beat", "division", "tick"].map { part in
                        guard let v = toolbar.values[side + "." + part]?.number else {
                            throw Problem(
                                "locators_hidden", "Custom LCD must show both locator positions in bars and beats.")
                        }
                        return Int(v)
                    }
                }
            }
            let before = try pair(bar)
            if write {
                let order =
                    end <= before[0][0] ? [("left", start), ("right", end)] : [("right", end), ("left", start)]
                for (group, value) in order {
                    try checkAccess()
                    _ = try bar.setPosition(["bar": value, "beat": 1, "division": 1, "tick": 1], group: group)
                }
                if args["enabled"] is Bool { _ = try bar.setToggle("cycle", args.flag("enabled")) }
            }
            let fresh = try Toolbar(w)
            let after = try pair(fresh)
            let d = compact([
                "before": before, "left": after[0], "right": after[1], "cycle": fresh.toggle("cycle"),
                "units": "bar, beat, division, tick",
            ])
            if !write {
                answer = observed(d)
            } else if after == [[start, 1, 1, 1], [end, 1, 1, 1]]
                && (args["enabled"] == nil || fresh.toggle("cycle") == args.flag("enabled"))
            {
                answer = verified(d, "Both Logic locators read back at exact bar boundaries.")
            } else {
                answer = sent(d, "Cycle range differs from the requested bounds.")
            }
        } catch {
            let primary = String(describing: error)
            if switchNeeded {
                do { _ = try changeLCD(w, to: initial) } catch {
                    throw Problem(
                        "lcd_restore_failed", "Inspect LCD and locator state. Original mode could not be restored.",
                        ["original": initial, "failure": primary, "restoreFailure": String(describing: error)])
                }
            }
            throw error
        }
        if switchNeeded {
            _ = try changeLCD(w, to: initial)
            answer["restoredMode"] = initial
        }
        return answer
    }
}
