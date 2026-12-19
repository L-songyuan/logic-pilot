import AppKit
import Foundation

let commonKeys = [
    "AXRole", "AXSubrole", "AXIdentifier", "AXTitle", "AXDescription", "AXValue", "AXValueDescription", "AXEnabled",
    "AXSelected", "AXFocused", "AXHelp", "AXMinValue", "AXMaxValue", "AXSizeDescription", "AXRoleDescription",
    "AXExpanded", "AXPlaceholderValue",
]

extension Element {
    func fingerprint(_ o: Obj) -> String {
        // Data-bearing labels disambiguate unlabeled list rows. A control's value stays separate.
        let name = o.str("AXTitle") + "|" + o.str("AXDescription")
        let extra = ["AXStaticText", "AXRow", "AXCell"].contains(o.str("AXRole")) ? o.str("AXValue") : ""
        return hashKey(o.str("AXRole"), o.str("AXSubrole"), o.str("AXIdentifier"), name, extra)
    }
    func toItem(_ w: Window, full: Bool = false, attrs: Obj? = nil) -> Obj {
        let o = attrs ?? batch(commonKeys)
        let role = o.str("AXRole")
        let hidden = o.str("AXSubrole") == "AXSecureTextField"
        let parent = ref("AXParent")?.batch(["AXRole", "AXIdentifier", "AXDescription", "AXTitle"]) ?? [:]
        let key = hashKey(w.key, fingerprint(o), fingerprint(parent))
        let path = route.map(String.init).joined(separator: ".")
        var d = compact([
            "ref": w.key + "/" + path + "/" + key, "path": path, "role": role,
            "subrole": o["AXSubrole"], "id": o["AXIdentifier"], "title": o["AXTitle"],
            "label": o["AXDescription"], "value": hidden ? nil : o["AXValue"],
            "display": o["AXValueDescription"], "enabled": o["AXEnabled"],
            "selected": o["AXSelected"], "focused": o["AXFocused"], "expanded": o["AXExpanded"],
            "min": o["AXMinValue"], "max": o["AXMaxValue"], "frame": frame?.json,
            "children": count, "actions": actions, "writable": !hidden && canSet(),
        ])
        if full {
            d["help"] = o["AXHelp"]
            d["sizeDescription"] = o["AXSizeDescription"]
            d["roleLabel"] = o["AXRoleDescription"]
            d["placeholder"] = o["AXPlaceholderValue"]
            d["settable"] = attributes.filter { canSet($0) }
        }
        return d.filter { k, v in
            if let str = v as? String, str.isEmpty && k != "path" && k != "value" { return false }
            if k == "enabled", (v as? Bool) == true || !attributes.contains("AXEnabled") { return false }
            if k == "focused", (v as? Bool) == false { return false }
            if k == "actions", let a = v as? [String], a.isEmpty { return false }
            return true
        }
    }
}

extension Session {
    func resolve(_ ref: String) throws -> (Window, Element) {
        let pieces = ref.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard pieces.count == 3, !pieces[0].isEmpty, pieces[1].count <= 420 else {
            throw Problem("bad_ref", "Use a fresh element ref, verbatim.")
        }
        let parts = pieces[1].split(separator: ".")
        let route = parts.compactMap { Int($0) }
        let w = try window(pieces[0])
        guard parts.count == route.count, route.count < 80, route.allSatisfy({ $0 >= 0 && $0 < 1_000_000 }),
            let el = w.element.at(route), el.toItem(w).str("ref") == ref
        else {
            throw Problem("stale_control", "The window, parent, control identity or order changed. Inspect again.")
        }
        return (w, el)
    }
    func inspect(_ args: Obj) throws -> Obj {
        let origin: (Window, Element)
        if !args.str("ref").isEmpty {
            origin = try resolve(args.str("ref"))
        } else {
            let w = try window(args.str("window"))
            origin = (w, w.element)
        }
        let (w, base) = origin
        let depth = max(0, min(45, args.int("depth", args.str("query").isEmpty ? 2 : 18)))
        let budget = max(1, min(24000, args.int("budget", 2400)))
        let offset = max(0, args.int("offset"))
        let limit = max(1, min(220, args.int("limit", 35)))
        let query = norm(args.str("query"))
        let role = args.str("role")
        let identifier = args.str("id")
        let exact = args.flag("exact")
        var matched = 0
        var items = [Obj]()
        var more = false
        let scan = base.scan(depth: depth, limit: budget) { el in
            let a = el.batch(commonKeys)
            if !role.isEmpty && a.str("AXRole") != role { return true }
            if !identifier.isEmpty && a.str("AXIdentifier") != identifier { return true }
            if args.flag("writableOnly") && !el.canSet() { return true }
            if !query.isEmpty {
                let keys =
                    [
                        "AXTitle", "AXValue", "AXDescription", "AXValueDescription", "AXIdentifier",
                        "AXRoleDescription",
                    ] + (args.flag("searchHelp") ? ["AXHelp"] : [])
                if !keys.contains(where: {
                    let s = norm(a.str($0))
                    return exact ? s == query : s.contains(query)
                }) {
                    return true
                }
            }
            matched += 1
            if matched <= offset { return true }
            if items.count == limit {
                more = true
                return false
            }
            items.append(el.toItem(w, full: args.flag("detail"), attrs: a))
            return true
        }
        return observed(
            compact([
                "window": w.key, "title": w.title, "project": projectKey,
                "items": items, "visited": scan.count, "depth": depth,
                "nextOffset": more ? offset + items.count : nil,
                "budgetReached": scan.cut && !more, "offset": offset,
            ]))
    }
    func ui(_ args: Obj) throws -> Obj {
        let (w, el) = try resolve(args.require("ref"))
        try assertWindow(w, allowDialog: true)
        if projectKey != nil { _ = try checkProject(args) }
        guard args.flag("confirm") else {
            throw Problem("confirmation_required", "Set confirm=true for this specific inspected control.")
        }
        if !ControlMode.interactive
            && (w.modal || !w.sheets.isEmpty
                || !["AXSlider", "AXCheckBox", "AXRow", "AXLayoutItem", "AXIncrementor"].contains(el.role))
        {
            throw ControlMode.blocked("Use a direct numeric/selection control in the main window.")
        }
        if el.role == "AXButton"
            && ["不保存", "不储存", "不儲存", "不要儲存", "Don’t Save", "Don't Save", "Discard Changes", "放弃更改"].contains(el.title)
        {
            throw Problem(
                "save_decision",
                "Preserve current changes. Use master recover for a pending exchange, or let the operator resolve this document prompt."
            )
        }
        if w.isTracks && el.subrole == "AXCloseButton" {
            throw Problem("use_project_tool", "Use logic_project close to protect the current project.")
        }
        if ["open-panel", "save-panel"].contains(w.element.identifier) && el.identifier == "OKButton" {
            throw Problem("use_file_tool", "Use logic_files with a verified file selection.")
        }
        guard el.subrole != "AXSecureTextField" else {
            throw Problem("protected_field", "Secure fields cannot be edited.")
        }
        if let sheet = w.sheets.last, !el.isInside(sheet) {
            throw Problem("sheet_open", "Choose an element inside the current sheet.")
        }
        let action = try args.require("action")
        let before = el.toItem(w)
        if let expected = args["expected"], !sameScalar(expected, el.value) {
            throw Problem("value_changed", "Current value differs from expected.", ["before": before])
        }
        var attribute = "AXValue"
        var goal: Any?
        switch action {
        case "set", "select", "focus", "expand", "minimize", "fullscreen":
            guard let v = args["value"] else { throw Problem("missing_argument", "Set value to the intended value.") }
            let attrs = [
                "set": "AXValue", "select": "AXSelected", "focus": "AXFocused", "expand": "AXExpanded",
                "minimize": "AXMinimized", "fullscreen": "AXFullScreen",
            ]
            attribute = attrs[action] ?? "AXValue"
            if action != "set" && !(v is Bool) { throw Problem("bad_type", "Use a boolean value.") }
            if let n = v as? NSNumber, action == "set" {
                if let min = decimal(el.raw("AXMinValue")), n.doubleValue < min {
                    throw Problem("range", "Below minimum.", ["min": min])
                }
                if let max = decimal(el.raw("AXMaxValue")), n.doubleValue > max {
                    throw Problem("range", "Above maximum.", ["max": max])
                }
            }
            goal = v
            if !sameScalar(v, Element.sanitized(el.raw(attribute))) { try el.set(v, attr: attribute) }
        case "press", "increment", "decrement", "showMenu", "confirm", "cancel", "raise", "perform":
            let keys = [
                "press": "AXPress", "increment": "AXIncrement", "decrement": "AXDecrement", "showMenu": "AXShowMenu",
                "confirm": "AXConfirm", "cancel": "AXCancel", "raise": "AXRaise",
            ]
            let key = keys[action] ?? args.str("axAction")
            guard !key.isEmpty, el.actions.contains(key) else {
                throw Problem("invalid_action", "Use a listed action.", ["actions": el.actions])
            }
            try el.action(key)
        default: throw Problem("unknown_action", "Unsupported accessibility operation.")
        }
        ms(105)
        let actual = Element.sanitized(el.raw(attribute))
        let after = el.role.isEmpty ? nil : el.toItem(w)
        refresh()
        var d = compact([
            "before": before, "after": after, "actual": actual, "attribute": attribute, "goal": goal,
            "front": front?.key, "blockingWindow": modalWindow?.key,
        ])
        if let goal = goal, sameScalar(goal, actual), after != nil {
            return verified(d, "Same AX attribute read back on the targeted element.")
        }
        if action == "press", el.role == "AXCheckBox", let a = before["value"], let b = actual, !sameScalar(a, b) {
            d["changed"] = true
            return verified(d, "Checkbox state changed on the same control.")
        }
        return sent(d, "Inspect the effect in Logic. A received action does not establish the desired outcome.")
    }
}
func sameScalar(_ a: Any?, _ b: Any?) -> Bool {
    if let a = a as? String, let b = b as? String { return a == b }
    if let a = a as? NSNumber, let b = b as? NSNumber { return abs(a.doubleValue - b.doubleValue) <= 0.00001 }
    return false
}
