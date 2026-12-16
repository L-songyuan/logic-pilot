import AppKit
import Foundation

extension Window {
    var pluginName: String? {
        guard !isTracks, ["AXDialog", "AXFloatingWindow", "AXStandardWindow"].contains(element.subrole) else {
            return nil
        }
        let nodes = element.children
        guard
            nodes.contains(where: {
                ["AXCheckBox", "AXButton"].contains($0.role) && matches($0.desc, ["旁通", "Bypass", "Power"])
            }),
            nodes.contains(where: { $0.role == "AXButton" && matches($0.desc, ["关闭", "Close"]) })
        else { return nil }
        return nodes.reversed().compactMap { e -> String? in
            guard e.role == "AXStaticText" else { return nil }
            let s = e.string("AXValue")
            if s.isEmpty || s == title || s.contains("：") || s.hasSuffix(":") { return nil }
            return s
        }.first
    }
}

struct DisplayValue {
    let value: Double
    let unit: String
    init?(_ text: String) {
        let s = text.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "−", with: "-")
        guard let range = s.range(of: #"^[+-]?(?:[0-9]+(?:[.,][0-9]+)?|[.,][0-9]+)"#, options: .regularExpression),
            let v = Double(s[range].replacingOccurrences(of: ",", with: "."))
        else { return nil }
        let suffix = s[range.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch suffix {
        case "khz":
            value = v * 1000
            unit = "hz"
        case "s", "sec":
            value = v * 1000
            unit = "ms"
        case "", "db", "db/oct", "hz", "ms", "%", "cent", "cents", "st", "semitones", "x", "dbfs", "bpm", "°":
            value = v
            unit = suffix
        default: return nil
        }
    }
}

func setDisplayed(_ el: Element, target: Double, unit: String, tolerance: Double, validate: () throws -> Void) throws
    -> Obj
{
    let source = el.vd
    guard let base = DisplayValue(source), base.unit == unit.lowercased(), let low = decimal(el.raw("AXMinValue")),
        let high = decimal(el.raw("AXMaxValue")), let start = el.number, start >= low, start <= high, el.canSet()
    else {
        throw Problem(
            "unsupported_unit",
            "Use the currently displayed unit (kHz becomes Hz, seconds become ms) or explicit raw mode.",
            ["display": source])
    }
    var previous = base.value
    var raw = start
    var moves = 0
    let until = ProcessInfo.processInfo.systemUptime + 6
    while abs(previous - target) > tolerance && moves < 1800 && ProcessInfo.processInfo.systemUptime < until {
        if moves % 10 == 0 { try validate() }
        let up = previous < target
        let step = high - low >= 2 ? 1.0 : max((high - low) / 200.0, 0.000001)
        let nextRaw = min(high, max(low, raw + (up ? step : -step)))
        if nextRaw == raw { break }
        try el.set(nextRaw)
        moves += 1
        guard let newRaw = el.number, newRaw != raw, let actual = DisplayValue(el.vd), actual.unit == base.unit else {
            break
        }
        let x = actual.value
        if (up && x < previous) || (!up && x > previous) {
            try el.set(raw)
            throw Problem(
                "non_monotone", "The unit moved in the opposite direction. A single step back was attempted.",
                ["before": source, "after": el.vd])
        }
        if (up && x > target) || (!up && x < target) {
            if abs(previous - target) < abs(x - target) {
                try el.set(raw)
                moves += 1
            }
            break
        }
        previous = x
        raw = newRaw
    }
    try validate()
    ms(65)
    let display = el.vd
    let final = DisplayValue(display)
    let d = compact([
        "before": source, "beforeRaw": start, "requested": target, "unit": base.unit, "after": display,
        "actual": final?.value, "afterRaw": el.number, "steps": moves, "tolerance": tolerance,
    ])
    return final?.unit == base.unit && abs((final?.value ?? .infinity) - target) <= tolerance
        ? verified(d, "Same labeled parameter read back in display units.")
        : sent(d, "Target outside tolerance or display changed. Do not automatically repeat.")
}

extension Session {
    func plugins(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        if action == "windows" {
            let windows = winList.compactMap { w -> Obj? in
                guard let name = w.pluginName else { return nil }
                return ["plugin": name, "strip": w.title, "window": w.key, "front": w.key == front?.key]
            }
            return observed([
                "editors": windows,
                "scope": "Visible Logic-hosted plug-in windows. Activate Logic before enumerating floating editors.",
            ])
        }
        let w = try window(args.str("window"))
        guard let plugin = w.pluginName else {
            throw Problem(
                "not_plugin", "Select a Logic plug-in editor window or use logic_inspect for a custom view.")
        }
        if action == "parameters" {
            let query = norm(args.str("query"))
            var descriptors = [Obj]()
            let limit = max(1, min(200, args.int("limit", 55)))
            let offset = max(0, args.int("offset"))
            let scan = w.element.scan(depth: 24, limit: 5000) { el in
                let o = el.batch(commonKeys)
                let role = o.str("AXRole")
                if ![
                    "AXSlider", "AXCheckBox", "AXPopUpButton", "AXRadioButton", "AXTextField", "AXIncrementor",
                    "AXValueIndicator", "AXMenuButton", "AXButton",
                ].contains(role) {
                    return true
                }
                let label = o.str("AXDescription").isEmpty ? o.str("AXTitle") : o.str("AXDescription")
                if !query.isEmpty && !norm(label).contains(query) { return true }
                let item = el.toItem(w, attrs: o)
                let parsed = DisplayValue(o.str("AXValueDescription"))
                descriptors.append(
                    compact([
                        "ref": item["ref"], "name": label, "role": role, "raw": o["AXValue"],
                        "display": o["AXValueDescription"], "unit": parsed?.unit, "numeric": parsed?.value,
                        "writable": item["writable"], "actions": item["actions"], "id": o["AXIdentifier"],
                        "minRaw": o["AXMinValue"], "maxRaw": o["AXMaxValue"],
                    ]))
                return true
            }
            return observed([
                "plugin": plugin, "strip": w.title, "window": w.key, "matched": descriptors.count,
                "budgetReached": scan.cut,
                "parameters": Array(descriptors.dropFirst(offset).prefix(limit)),
            ])
        }
        let project = try checkProject(args)
        try assertWindow(w, allowDialog: true)
        guard args.str("plugin") == plugin, args.str("stripName") == w.title else {
            throw Problem("stale_plugin", "Set plugin and stripName to the exact names from the current editor.")
        }
        if action == "view" {
            guard
                let view = w.element.children.first(where: {
                    $0.role == "AXMenuButton" && matches($0.desc, ["显示", "View"])
                })
            else {
                throw Problem("no_view", "The editor does not expose a View menu.")
            }
            let popup = try triggerPopup(view, context: false)
            var cancel = true
            defer { if cancel { try? popup.action("AXCancel") } }
            let labels = args.str("mode") == "controls" ? ["控制", "Controls"] : ["编辑器", "Editor"]
            guard let chosen = popupEntries(popup).first(where: { $0.path.count == 1 && matches($0.path[0], labels) })
            else {
                throw Problem("view_unavailable", "Controls/Editor option is not present in this plug-in.")
            }
            try chosen.element.action()
            cancel = false
            ms(630)
            refresh()
            let d = compact(["window": front?.key, "plugin": front?.pluginName, "chosen": chosen.path])
            return sent(d, "Inspect parameters and the refreshed editor window.")
        }
        if action == "close" {
            guard
                let close = w.element.children.first(where: {
                    $0.role == "AXButton" && matches($0.desc, ["关闭", "Close"])
                })
            else { throw Problem("no_close", "Cannot identify the editor close control.") }
            try close.action()
            ms(160)
            refresh()
            let d: Obj = ["plugin": plugin, "window": w.key]
            return !winList.contains(where: { $0.key == w.key })
                ? verified(d, "Editor window disappeared.") : sent(d, "Check the editor window.")
        }
        guard action == "set" else { throw Problem("unknown_action", "Unknown plug-in action.") }
        let toolbar = try Toolbar(project)
        guard toolbar.toggle("record") != true, toolbar.toggle("play") == false else {
            throw Problem("transport_not_stopped", "Stop playback before parameter edits.")
        }
        let (ew, el) = try resolve(args.require("ref"))
        guard ew.key == w.key, let expected = args["expected"], sameScalar(expected, el.value) else {
            throw Problem(
                "value_changed", "Parameter changed. Get parameters again and pass the exact raw expected value.",
                compact(["raw": el.value, "display": el.vd]))
        }
        let name = el.label
        func validate() throws {
            try checkAccess()
            guard el.label == name, w.pluginName == plugin, w.element.title == w.title,
                project.projectRef == args.str("project")
            else {
                throw Problem("target_changed", "Editor context changed during the operation.")
            }
        }
        try validate()
        var response: Obj
        if el.role == "AXCheckBox" {
            guard args["enabled"] is Bool, let old = el.number else {
                throw Problem("missing_switch", "Provide enabled.")
            }
            let desired = args.flag("enabled")
            if desired != (old != 0) {
                try el.action()
                ms(85)
            }
            let d = compact(["beforeRaw": old, "afterRaw": el.number, "desiredCheckbox": desired])
            response =
                el.number == (desired ? 1 : 0)
                ? verified(d, "Checkbox state read back. Host bypass polarity can differ from mixer bypass.")
                : sent(d, "Check switch.")
        } else {
            guard let value = args.number("value"), el.role == "AXSlider" else {
                throw Problem("not_numeric", "Use an AX slider or checkbox. For other controls use logic_ui.")
            }
            if args.str("unit") == "raw" {
                response = try adjustSlider(
                    el, target: value, volume: false, tolerance: args.number("tolerance") ?? 0.00001,
                    validate: validate)
            } else {
                let unit = args.str("unit")
                response = try setDisplayed(
                    el, target: value, unit: unit, tolerance: args.number("tolerance") ?? 0.0001, validate: validate)
            }
        }
        try validate()
        response["plugin"] = plugin
        response["strip"] = w.title
        response["name"] = name
        return response
    }
}
