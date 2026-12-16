import AppKit
import Foundation

struct EventSurface {
    let window: Window, group: Element, table: Element
    let columns: [String], rows: [Element]
    let path: String
    static func find(_ w: Window) -> EventSurface? {
        let candidates = w.element.all(
            6, limit: 650,
            descend: { !["AXOutline", "AXLayoutArea", "AXLayoutItem", "AXTable", "AXList"].contains($0.role) },
            {
                $0.role == "AXGroup" && matches($0.desc, ["事件", "Event", "Events", "Event List", "事件列表"])
            })
        for group in candidates {
            guard let table = group.find(5, limit: 150, { $0.role == "AXTable" }) else { continue }
            let cols = table.elements("AXColumns").map(\.identifier)
            guard ["Position", "Status", "Ch", "Num", "Val", "Length"].allSatisfy(cols.contains) else { continue }
            let path =
                group.children.first { matches($0.desc, ["片段路径", "Region Path", "Region"]) }?.string("AXValue")
                ?? w.title
            return EventSurface(
                window: w, group: group, table: table, columns: cols, rows: table.elements("AXRows"), path: path)
        }
        return nil
    }
    var output: Element? {
        group.children.first { $0.role == "AXCheckBox" && matches($0.desc, ["MIDI 输出", "MIDI Out", "MIDI Output"]) }
    }
    func fields(_ i: Int) throws -> [String: Element] {
        guard rows.indices.contains(i) else { throw Problem("event_index", "Read the current event list.") }
        let cells = rows[i].children
        guard cells.count == columns.count else {
            throw Problem("event_layout", "Unexpected Event List column layout.")
        }
        var fields = [String: Element]()
        for (key, cell) in zip(columns, cells) {
            if let child = cell.children.first { fields[key] = child }
        }
        return fields
    }
    func item(_ i: Int, detail: Bool = false) throws -> Obj {
        let parts = try fields(i)
        var d: Obj = ["row": i + 1]
        for k in columns {
            guard let e = parts[k] else { continue }
            if e.role == "AXGroup" {
                let group = e.children.compactMap { $0.number.map { Int($0) } }
                if !group.isEmpty { d[k] = group } else if !e.desc.isEmpty { d[k] = e.desc }
            } else if e.role == "AXSlider" {
                let text = e.vd
                if let v = e.number { d[k + "Raw"] = v }
                d[k] = text.isEmpty ? e.value : text
            } else {
                d[k] = e.desc.isEmpty ? e.value : e.desc
            }
        }
        if matches(d.str("Status"), ["音符", "Note"]) {
            d["pitch"] = d["NumRaw"]
            d["velocity"] = decimal(d["Val"])
        }
        let canonical = try JSONSerialization.data(withJSONObject: d, options: .sortedKeys)
        d["event"] = "ev_" + hashKey(window.key, path, String(rows.count), canonical.base64EncodedString())
        d["selected"] = rows[i].bool("AXSelected")
        if detail { d["controls"] = parts.mapValues { $0.toItem(window) } }
        return d
    }
    func list(_ args: Obj) throws -> Obj {
        let offset = max(0, min(rows.count, args.int("offset")))
        let limit = max(1, min(args.flag("detail") ? 15 : 200, args.int("limit", 50)))
        let page = try (offset..<min(rows.count, offset + limit)).map { try item($0, detail: args.flag("detail")) }
        return observed(
            compact([
                "window": window.key, "path": path, "rowCount": rows.count, "columns": columns, "events": page,
                "offset": offset, "audition": output?.number.map { $0 != 0 },
                "scope":
                    "Rows currently exposed by Logic Event List, subject to its filters. Position/Length are Logic components, not quarter-note beats. Pitch is MIDI number. ValRaw may be 32-bit.",
            ]))
    }
}

extension Session {
    func eventCommand(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        if action == "open" {
            let w = try allowProjectWrite(args, stopRequired: true)
            let all = try Arrangement(w).regions()
            guard let r = all.first(where: { $0.ref == args.str("region") && $0.kind == "midi" }) else {
                throw Problem("missing_midi_clip", "Use a fresh MIDI region ref from logic_regions list.")
            }
            try selectRegion(r, el: r.e, all: all)
            try runMenu(menuNamed([["窗口", "Window"], ["打开事件列表", "Open Event List"]]))
            ms(220)
            guard
                let surface = waitFor(
                    2.0, step: 100,
                    { () -> EventSurface? in
                        self.refresh()
                        guard let front = self.front, front.document == w.document else { return nil }
                        return EventSurface.find(front)
                    })
            else { return sent(overview(), "Event List could not be identified. Inspect the window.") }
            var data = try surface.list(args)
            data["region"] = r.ref
            return surface.path == r.name
                ? verified(data, "Event List showed the selected MIDI region name.")
                : sent(data, "Check which region the current Event List displays.")
        }
        let w = try window(args.str("window"))
        guard let table = EventSurface.find(w) else {
            throw Problem("not_event_list", "Open the Event List for the intended MIDI region.")
        }
        if action == "list" { return try table.list(args) }
        if action == "capture" {
            let project = try checkProject(args)
            guard project.document == w.document, table.rows.count <= 2000 else {
                throw Problem("capture_limit", "Use the same project and at most 2000 visible rows.")
            }
            let items = try table.rows.indices.map { try table.item($0) }
            refresh()
            guard projectKey == args.str("project"), let fresh = try? window(w.key),
                let verify = EventSurface.find(fresh),
                verify.rows.count == items.count, verify.path == table.path
            else { throw Problem("event_changed", "Event List identity or row count changed.") }
            let fingerprints = try verify.rows.indices.map { try verify.item($0).str("event") }
            guard fingerprints == items.map({ $0.str("event") }) else {
                throw Problem("event_changed", "The Event List changed during capture.")
            }
            return observed(["path": table.path, "rowCount": items.count, "events": items])
        }
        let main = try allowProjectWrite(args, stopRequired: true, main: false)
        try assertWindow(w)
        guard main.document == w.document else {
            throw Problem("other_project", "Event window belongs to a different project.")
        }
        if action == "close" {
            guard !w.isTracks,
                matches(String(w.title.components(separatedBy: " - ").last ?? ""), ["事件列表", "Event List"]),
                let close = w.element.ref("AXCloseButton")
            else { throw Problem("unsafe_close", "Close only a separate Event List window.") }
            try close.action()
            ms(150)
            refresh()
            return responsive && !winList.contains(where: { $0.key == w.key })
                ? verified(overview(), "Event List closed.") : sent(overview(), "Check the Event List window.")
        }
        guard action == "set" else { throw Problem("unknown_action", "Unknown event action.") }
        let index = args.int("row") - 1
        let entry = try table.item(index)
        guard !args.str("event").isEmpty, entry.str("event") == args.str("event") else {
            throw Problem("stale_event", "Event content, order or window changed. Read again.")
        }
        guard matches(entry.str("Status"), ["音符", "Note"]) else {
            throw Problem("not_note", "Only individual MIDI notes can be changed with this action.")
        }
        guard let value = args.number("value"), value.rounded() == value else {
            throw Problem("bad_event_value", "Specify an integer note value.")
        }
        let column = try args.require("field")
        let address: [String: String] = [
            "pitch": "Num", "velocity": "Val", "channel": "Ch", "lengthDivisions": "Length", "lengthTicks": "Length",
            "lengthBeats": "Length",
        ]
        let timing = args.flag("timing") && args.flag("silentOnly")
        let sourceName =
            timing && NoteRevision.Edit.fields[column] != nil
            ? (column.hasPrefix("position") ? "Position" : "Length") : address[column]
        guard let id = sourceName, let source = try table.fields(index)[id] else {
            throw Problem("event_field", "Missing note column.")
        }
        let components =
            timing ? NoteRevision.Edit.fields : ["lengthBeats": 1, "lengthDivisions": 2, "lengthTicks": 3]
        let control: Element
        if let n = components[column] {
            let cells = source.children
            guard cells.count == 4, cells[n].role == "AXSlider", let units = entry[id] as? [Int], units.count == 4,
                value >= (id == "Position" ? 1 : 0), value <= (n == 0 ? 9999 : 960),
                units.enumerated().contains(where: { $0.offset == n ? value > 0 : $0.element > 0 })
            else {
                throw Problem("length_invalid", "Check length component and ensure duration remains positive.")
            }
            control = cells[n]
        } else {
            let range: ClosedRange<Double> = column == "pitch" ? 0...127 : column == "channel" ? 1...16 : 1...127
            guard range.contains(value) else {
                throw Problem("note_range", "Pitch 0–127, velocity 1–127 and channel 1–16.")
            }
            control = source
        }
        guard control.canSet(), let out = table.output, let audition = out.number else {
            throw Problem("note_controls", "Expose a writable slider and MIDI Out toggle in the Event List.")
        }
        let selection = table.table.elements("AXSelectedRows")
        guard selection.isEmpty || (selection.count == 1 && selection[0].same(table.rows[index])) else {
            throw Problem("multi_selection", "Deselect other Event List rows before editing one note.")
        }
        if args.flag("silentOnly") && (audition != 0 || !selection.isEmpty || app.isActive || app.isHidden) {
            throw Problem("note_output", "MIDI Out, selection or foreground changed.")
        }
        if audition != 0 {
            try out.action()
            ms(80)
            guard out.number == 0 else { throw Problem("audition_on", "MIDI audition did not switch off.") }
        }
        var editError: Error?
        var steps = 0
        do {
            func displayed() -> Double? { column == "velocity" ? decimal(control.vd) : control.number }
            guard var now = displayed() else {
                throw Problem("event_unreadable", "The source note value is unavailable.")
            }
            while now != value && steps < 255 {
                if steps % 6 == 0 {
                    try checkAccess()
                    guard w.element.title == w.title, main.projectRef == args.str("project"),
                        !args.flag("silentOnly")
                            || (!app.isActive && !app.isHidden && out.number == 0
                                && table.table.elements("AXSelectedRows").isEmpty)
                    else {
                        throw Problem("editor_changed", "The event context changed.")
                    }
                }
                let target: Double
                if column == "velocity", (decimal(control.raw("AXMaxValue")) ?? 0) > 127 {
                    target = value * 33_554_432
                } else if components[column] != nil {
                    target = now + (value > now ? 1 : -1)
                } else {
                    target = value
                }
                try control.set(target)
                steps += 1
                guard let step = displayed(), abs(step - value) < abs(now - value) else { break }
                now = step
            }
        } catch { editError = error }
        if audition != 0 {
            guard !ControlMode.interactive || NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
                w.element.title == w.title, out.number == 0
            else {
                throw Problem(
                    "audition_restore", "Check MIDI Out in Event List. Could not establish safe restoration.",
                    ["steps": steps])
            }
            try out.action()
            ms(80)
            guard out.number == audition else {
                throw Problem("audition_restore", "MIDI Out restoration unconfirmed.")
            }
        }
        if let error = editError { throw error }
        ms(65)
        refresh()
        guard let current = try? window(w.key), let final = EventSurface.find(current), final.path == table.path,
            final.rows.count == table.rows.count
        else {
            throw Problem("event_changed", "Event List changed during note edit.")
        }
        let after = try final.item(index)
        var actual: Double?
        if let n = components[column], let parts = after[id] as? [Int], parts.indices.contains(n) {
            actual = Double(parts[n])
        } else if column == "channel" {
            actual = decimal(after["ChRaw"])
        } else {
            actual = decimal(after[column])
        }
        let data = compact([
            "before": entry, "after": after, "steps": steps, "target": value, "actual": actual,
            "auditionRestored": out.number == audition,
        ])
        var expectedPosition = entry["Position"] as? [Int]
        if id == "Position", let n = components[column], expectedPosition?.count == 4 {
            expectedPosition?[n] = Int(value)
        }
        let intact =
            expectedPosition == (after["Position"] as? [Int])
            && entry.str("Status") == after.str("Status")
        return actual == value && intact
            ? verified(data, "Event List row, position and target value read back.")
            : sent(data, "The note may have moved or the displayed value differs. Refresh the Event List.")
    }
}
