import AppKit
import Foundation

struct MixMove {
    let track: Track
    let field: String
    let before: Any
    let desired: Any
    var summary: Obj {
        ["track": track.ref, "name": track.name, "field": field, "before": before, "target": desired]
    }
    func request(_ project: String, undo: Bool = false) -> Obj {
        var args: Obj = ["project": project, "action": field, "track": track.ref, "expectedName": track.name]
        args[field == "mute" || field == "solo" ? "enabled" : "value"] = undo ? before : desired
        return args
    }
    func current() -> Any? {
        let control = track.controls[field]
        guard let c = control, let value = c.number else { return nil }
        switch field {
        case "volume": return faderDB(c)
        case "pan": return value - 64
        case "mute", "solo": return value != 0
        default: return nil
        }
    }
    func satisfied(_ actual: Any?) -> Bool {
        if field == "volume", let x = decimal(actual), let y = decimal(desired) { return abs(x - y) <= 0.051 }
        return sameScalar(desired, actual)
    }
}

extension Session {
    func plan(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        let w = action == "preview" ? try checkProject(args) : try allowProjectWrite(args, stopRequired: true)
        let arrangement = try Arrangement(w)
        guard let entries = args["changes"] as? [Obj], !entries.isEmpty, entries.count <= 32 else {
            throw Problem("changes", "A batch accepts 1–32 track changes.")
        }
        if !ControlMode.interactive && entries.contains(where: { $0.str("field") == "mute" })
            && (entries.contains(where: { $0.str("field") == "solo" })
                || arrangement.tracks.contains(where: { $0.controls["solo"]?.number == 1 }))
        {
            throw Problem("solo_active", "Avoid combining Solo with mute changes. Mute indications may pulse.")
        }
        var moves = [MixMove]()
        var keys = Set<String>()
        for entry in entries {
            let t = try arrangement.target(entry)
            let field = try entry.require("field")
            guard keys.insert(t.ref + field).inserted else {
                throw Problem("repeated_control", "Use one target per control per batch.")
            }
            guard let c = t.controls[field], c.enabled, let target = entry["target"] else {
                throw Problem(
                    "control_hidden", "Expand the track and show the requested control.",
                    ["name": t.name, "field": field])
            }
            let initial: Any
            switch field {
            case "volume":
                guard let v = faderDB(c), (-96...6).contains(v), let targetNumber = entry.number("target"),
                    (-96...6).contains(targetNumber), c.canSet()
                else { throw Problem("volume_range", "A readable finite source and target in -96…6 dB are needed.") }
                initial = v
            case "pan":
                guard let v = c.number, let wanted = entry.number("target"), (-64...63).contains(wanted),
                    wanted == wanted.rounded(), c.canSet()
                else {
                    throw Problem("pan_range", "Pan must be an integer from -64 through 63.")
                }
                initial = v - 64
            case "mute", "solo":
                guard let state = c.number, c.actions.contains("AXPress"), target is Bool else {
                    throw Problem("switch", "Supply a boolean for mute or solo.")
                }
                initial = state != 0
            default: throw Problem("unsupported_move", "Only volume, pan, mute and solo can be preflighted.")
            }
            if let expected = entry["expected"], !sameScalar(initial, expected) {
                throw Problem(
                    "precondition", "Expected value changed.", ["actual": initial, "name": t.name, "field": field])
            }
            moves.append(MixMove(track: t, field: field, before: initial, desired: target))
        }
        let data = try JSONSerialization.data(withJSONObject: moves.map(\.summary), options: .sortedKeys)
        let planID = "mix_" + hashKey(w.projectRef, data.base64EncodedString())
        let undo = moves.reversed().map { ["track": $0.track.ref, "field": $0.field, "target": $0.before] as Obj }
        if action == "preview" {
            return observed([
                "plan": planID, "changes": moves.map(\.summary), "restoreChanges": undo,
                "scope":
                    "Only the listed controls. Automation and linked group changes may affect additional controls. Apply requires a fresh matching plan.",
            ])
        }
        guard action == "apply", args.flag("confirm"), args.str("plan") == planID else {
            throw Problem(
                "stale_plan", "Use a fresh preview with identical changes, then pass plan and confirm=true.")
        }
        var completed = [Obj]()
        var attempted = 0
        let started = ProcessInfo.processInfo.systemUptime
        do {
            for move in moves {
                guard ProcessInfo.processInfo.systemUptime - started < 26 else {
                    throw Problem("batch_deadline", "Batch duration limit reached.")
                }
                refresh()
                _ = try allowProjectWrite(args, stopRequired: true)
                guard sameScalar(move.before, move.current()) else {
                    throw Problem(
                        "possible_group",
                        "Another action affected a pending target. Inspect automation and mix groups.", move.summary)
                }
                attempted += 1
                var r = try trackCommand(move.request(w.projectRef))
                r["observedValue"] = move.current()
                r["field"] = move.field
                r["track"] = move.track.ref
                completed.append(r)
                guard r.str("status") == "verified" else {
                    throw Problem(
                        "unverified_move", "An operation did not read back. No following moves were sent.", r)
                }
            }
            let final = try Arrangement(w)
            for move in moves {
                _ = try final.target(["track": move.track.ref])
                guard move.satisfied(move.current()) else {
                    throw Problem(
                        "final_mismatch", "A previously read value changed. Inspect mix groups or automation.",
                        move.summary)
                }
            }
            return verified(
                ["results": completed, "restoreChanges": undo, "plan": planID],
                "Every requested control verified after its move and at batch end.")
        } catch {
            if Dispatch.writes.isEmpty { throw error }
            let p = error as? Problem
            return result(
                "partial",
                [
                    "plan": planID, "code": p?.code ?? "batch", "message": p?.message ?? String(describing: error),
                    "attempted": attempted, "unattempted": moves.count - attempted,
                    "results": completed, "before": moves.map(\.summary), "retryWithoutInspection": false,
                    "recovery":
                        "No automatic rollback. Review current values and request an explicit new preview to restore only the affected controls.",
                ])
        }
    }
    func history(_ args: Obj) throws -> Obj {
        func entries() throws -> [String: MenuItem] {
            let groups = root.ref("AXMenuBar")?.children ?? []
            guard let edit = groups.first(where: { matches($0.title, ["编辑", "Edit"]) }),
                let menu = edit.children.first(where: { $0.role == "AXMenu" })
            else {
                throw Problem("edit_menu", "Edit menu is unavailable.")
            }
            var found = [String: MenuItem]()
            for node in menu.children.prefix(5) {
                let id = node.identifier
                if ["undo:", "redo:"].contains(id) {
                    let key = String(id.dropLast())
                    found[key] = MenuItem(
                        element: node, path: [edit.title, node.title], info: ["AXEnabled": node.enabled],
                        branch: false)
                }
            }
            return found
        }
        let action = try args.require("action")
        let items = try entries()
        if action == "list" { return observed(items.mapValues { $0.detail }) }
        _ = try allowProjectWrite(args, stopRequired: true)
        guard ["undo", "redo"].contains(action), args.flag("confirm"), let item = items[action],
            item.path.last == args.str("expectedTitle"), item.element.enabled
        else {
            throw Problem("history_changed", "Use list and confirm the exact current undo/redo title before acting.")
        }
        try runMenu(item)
        ms(180)
        refresh()
        let now = try entries()
        let out: Obj = ["previous": item.path, "after": now.mapValues { $0.detail }]
        return sent(out, "History command accepted. Inspect the affected content to confirm the undo/redo.")
    }
}
