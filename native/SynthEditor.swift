import Foundation

/// Only current AX controls qualify for writes. Catalog labels, MCU positions,
/// learned CC slots and AU addresses never stand in for an AX ref.
struct SynthMove {
    let ref: String, name: String, unit: String, display: String
    let before: Double, target: Double, tolerance: Double
    init(_ row: Obj, live: Obj) throws {
        ref = try row.require("ref")
        name = try row.require("name")
        unit = row.str("unit").lowercased()
        display = live.str("display")
        guard ref == live.str("ref"), name == live.str("name"), live.str("role") == "AXSlider", live.flag("writable"),
            let value = live.number("raw"), let expected = row.number("expected"),
            let rawTarget = row.number("value"),
            value.isFinite, rawTarget.isFinite, abs(expected - value) <= 0.000001,
            let low = live.number("minRaw"), let high = live.number("maxRaw"), low < high, value >= low, value <= high
        else {
            throw Problem(
                "synth_changed", "A slider, its identity, range or starting value changed. Take a new snapshot.",
                ["name": name])
        }
        if unit == "raw" {
            guard rawTarget >= low, rawTarget <= high else {
                throw Problem("synth_range", "Raw target outside the slider range.")
            }
        } else {
            guard let parsed = DisplayValue(display), parsed.unit == unit else {
                throw Problem("synth_unit", "Use this slider's actual unit or raw.", ["display": display])
            }
        }
        let eps = row.number("tolerance") ?? (unit == "raw" ? 0.00001 : 0.001)
        guard (0...1).contains(eps), unit != "raw" || eps <= max(0.00001, (high - low) / 1000) else {
            throw Problem("synth_tolerance", "Use a small explicit tolerance.")
        }
        before = value
        target = rawTarget
        tolerance = eps
    }
    var summary: Obj {
        ["ref": ref, "name": name, "unit": unit, "value": target, "expected": before, "tolerance": tolerance]
    }
    func undo(_ after: Double) -> Obj {
        ["ref": ref, "name": name, "unit": "raw", "value": before, "expected": after, "tolerance": 0.00001]
    }
    static func token(_ moves: [SynthMove], _ args: Obj) throws -> String {
        guard !moves.isEmpty, moves.count <= 8, Set(moves.map(\.ref)).count == moves.count else {
            throw Problem("synth_duplicate", "Use up to eight different live controls.")
        }
        let values = moves.map { m -> Obj in
            var details = m.summary
            details["display"] = m.display
            return details
        }
        let data = try JSONSerialization.data(withJSONObject: values, options: .sortedKeys)
        return "edit_"
            + hashKey(
                args.str("project"), args.str("window"), args.str("stripName"), args.str("instrument"),
                args.str("plugin"),
                data.base64EncodedString())
    }
}

extension Session {
    func synthEditor(_ args: Obj, thirdParty: Bool = false) throws -> Obj {
        let action = try args.require("action")
        let engine = try thirdParty ? args.require("plugin") : SynthName(args).title
        let strip = try args.require("stripName")
        let key = try args.require("window")
        func lookup(_ writing: Bool) throws -> Window {
            try verifyPID()
            let project = try checkProject(args)
            let w = try window(key)
            guard windowsAccessible, modalWindow == nil, soleSurfaceProject(project),
                w.title == strip, w.pluginName == engine,
                winList.filter({ $0.title == strip && $0.pluginName == engine }).count == 1
            else {
                throw Problem(
                    "synth_identity",
                    "Expected one visible, unambiguous editor on this channel strip. No window opened.")
            }
            if writing {
                try assertWindow(w)
                let toolbar = try Toolbar(project)
                guard toolbar.toggle("play") == false, toolbar.toggle("record") == false else {
                    throw Problem("transport_not_stopped", "Stop playback and recording before changing a patch.")
                }
                if let focus, ["AXTextField", "AXTextArea", "AXComboBox"].contains(focus.role), focus.canSet() {
                    throw Problem("text_editing", "Finish the current text edit first.")
                }
            }
            return w
        }
        let w = try lookup(false)
        let identity: Obj = [
            "project": args.str("project"), "stripName": strip, "window": key, "instrument": args.str("instrument"),
            "plugin": engine,
        ]
        func describe(_ e: Element, _ editor: Window) -> Obj {
            let data = e.batch(commonKeys)
            let item = e.toItem(editor, attrs: data)
            let label = data.str("AXDescription").isEmpty ? data.str("AXTitle") : data.str("AXDescription")
            let text = data.str("AXValueDescription")
            let p = DisplayValue(text)
            let raw = data.number("AXValue")
            let min = data.number("AXMinValue")
            let max = data.number("AXMaxValue")
            let usable = e.enabled && e.canSet() && raw != nil && min != nil && max != nil && !label.isEmpty
            return compact([
                "ref": item["ref"], "name": label, "role": data["AXRole"], "raw": raw, "display": text,
                "id": data["AXIdentifier"],
                "minRaw": min, "maxRaw": max, "numeric": p?.value, "unit": p?.unit, "writable": usable,
            ])
        }
        if action == "snapshot" {
            var sliders = [Obj]()
            let report = w.element.scan(depth: 24, limit: 5000) { e in
                if e.role == "AXSlider" { sliders.append(describe(e, w)) }
                return true
            }
            var meta = identity
            meta["budgetReached"] = report.cut
            meta["writableCount"] = sliders.filter { $0.flag("writable") }.count
            meta["snapshot"] =
                "ax_"
                + hashKey(
                    key,
                    try JSONSerialization.data(withJSONObject: sliders, options: .sortedKeys).base64EncodedString())
            meta["scope"] =
                "Exposed numeric sliders only. A snapshot is not a full preset. Use each returned ref, name and raw as expected. No window was opened."
            refresh()
            _ = try lookup(false)
            return SynthCatalog.select(sliders, args, collection: "parameters", base: meta)
        }
        guard ["preview", "apply"].contains(action), let requested = args["changes"] as? [Obj],
            (1...8).contains(requested.count)
        else {
            throw Problem("synth_plan", "Preview one to eight explicit, exposed parameters.")
        }
        func read(_ ref: String) throws -> Obj {
            let (win, element) = try resolve(ref)
            guard win.key == key else { throw Problem("synth_window", "Parameter belongs to a different editor.") }
            return describe(element, win)
        }
        let moves = try requested.map { try SynthMove($0, live: read($0.require("ref"))) }
        let token = try SynthMove.token(moves, args)
        var report = identity
        report["plan"] = token
        report["changes"] = moves.map(\.summary)
        if action == "preview" {
            report["before"] = moves.map { ["name": $0.name, "raw": $0.before, "display": $0.display] as Obj }
            report["scope"] =
                "Only a plan. No parameter changed. A displayed unit's exact range depends on the plug-in."
            return observed(report)
        }
        guard args.flag("confirm"), token == args.str("plan") else {
            throw Problem(
                "stale_plan", "Repeat preview with these exact values, then pass the new plan and confirm=true.")
        }
        var results = [Obj]()
        var undo = [Obj]()
        let start = ProcessInfo.processInfo.systemUptime
        do {
            for m in moves {
                guard ProcessInfo.processInfo.systemUptime - start < 25 else {
                    throw Problem("synth_timeout", "Time budget reached. Re-read the editor.")
                }
                refresh()
                _ = try lookup(true)
                let v = try read(m.ref)
                _ = try SynthMove(m.summary, live: v)
                guard v.str("display") == m.display else {
                    throw Problem("synth_linked", "A linked parameter changed before dispatch.")
                }
                var request = identity
                request.merge(m.summary, uniquingKeysWith: { _, b in b })
                request["action"] = "set"
                let result = try plugins(request)
                results.append(result)
                guard result.str("status") == "verified", let after = try read(m.ref).number("raw"),
                    sameScalar(after, result["afterRaw"])
                else {
                    throw Problem("synth_readback", "A parameter value did not settle. Inspect current state.")
                }
                undo.insert(m.undo(after), at: 0)
            }
            refresh()
            _ = try lookup(true)
            for entry in undo {
                let current = try read(entry.str("ref"))
                guard sameScalar(current["raw"], entry["expected"]) else {
                    throw Problem("synth_linked", "A linked parameter changed an earlier result.")
                }
            }
            report["results"] = results
            report["restoreChanges"] = undo
            return verified(
                report,
                "The same editor and every requested slider were rechecked. Preview restoreChanges to undo these controls."
            )
        } catch {
            if Dispatch.writes.isEmpty { throw error }
            let issue = error as? Problem
            report["code"] = issue?.code ?? "synth_partial"
            report["message"] = issue?.message ?? "Readback interrupted."
            report["results"] = results
            report["restoreChanges"] = undo
            report["retryWithoutInspection"] = false
            report["scope"] =
                "Stopped. Restore entries cover verified controls only. Inspect the failing and linked controls before recovery."
            return result("partial", report)
        }
    }
}
