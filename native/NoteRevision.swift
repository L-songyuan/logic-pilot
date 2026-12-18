import Foundation

struct NoteRevision {
    struct Edit {
        let row: Int
        let field: String
        let expected: Int, value: Int
        static let fields = [
            "positionBars": 0, "positionBeats": 1, "positionDivisions": 2, "positionTicks": 3, "lengthBars": 0,
            "lengthBeats": 1, "lengthDivisions": 2, "lengthTicks": 3,
        ]
        var group: String { field.hasPrefix("position") ? "Position" : "Length" }
        func read(_ event: Obj) -> Int {
            if let i = Self.fields[field] {
                guard let entry = event[group] as? [Int], entry.count == 4 else { return -1 }
                return entry[i]
            }
            return event.int(field == "channel" ? "ChRaw" : field, -1)
        }
        init(_ a: Obj) throws {
            row = a.int("row") - 1
            field = a.str("field")
            expected = a.int("expected", -1)
            value = a.int("value", -1)
            let timing = Self.fields[field] != nil
            let low = field == "velocity" || field == "channel" || field.hasPrefix("position") ? 1 : 0
            let hi = timing ? (field.hasSuffix("Bars") ? 9999 : 960) : (field == "channel" ? 16 : 127)
            guard timing || ["pitch", "velocity", "channel"].contains(field), (0..<192).contains(row),
                (low...hi).contains(value), (low...hi).contains(expected), value != expected,
                !timing || abs(value - expected) <= 240
            else {
                throw Problem("revision_event", "Use distinct note fields within the event range.")
            }
        }
    }
    static func verify(_ before: [Obj], _ after: [Obj], edit: Edit) throws {
        guard before.count == after.count, before.indices.contains(edit.row),
            edit.read(before[edit.row]) == edit.expected, edit.read(after[edit.row]) == edit.value
        else {
            throw Problem("revision_value", "MIDI revision did not read back on the same event.")
        }
        for i in before.indices {
            if i != edit.row {
                guard before[i].str("event") == after[i].str("event") else {
                    throw Problem("revision_changed", "A different event or the ordering changed.")
                }
            } else {
                var expected = before[i]
                if let n = Edit.fields[edit.field], var v = expected[edit.group] as? [Int], v.count == 4 {
                    v[n] = edit.value
                    expected[edit.group] = v
                } else {
                    expected[edit.field == "channel" ? "ChRaw" : edit.field] = edit.value
                }
                guard expected.str("Status") == after[i].str("Status"),
                    ["ChRaw", "pitch", "velocity"].allSatisfy({ expected.int($0, -1) == after[i].int($0, -1) }),
                    let pos = expected["Position"] as? [Int], pos.count == 4, pos == after[i]["Position"] as? [Int],
                    let length = expected["Length"] as? [Int], length.count == 4,
                    length == after[i]["Length"] as? [Int]
                else {
                    throw Problem(
                        "revision_identity", "A note's position, length, channel or untouched field changed.")
                }
            }
        }
    }
    static func key(_ rows: [Obj]) -> String { hashKey(rows.map { $0.str("event") }.joined(separator: "/")) }
}

extension Session {
    private func revisionRows(_ a: Obj) throws -> [Obj] {
        refresh()
        let w = try allowProjectWrite(a, stopRequired: true, main: false)
        let window = try window(a.require("window"))
        let bar = try Toolbar(w)
        let t = bar.snapshot()
        try assertWindow(window)
        guard !ControlMode.interactive, inputIssue == nil, !app.isHidden, soleSurfaceProject(w), !w.temporaryProject,
            bar.toggle("record") == false, w.document == window.document,
            t.str("meter") == a.str("meter"), abs((t.number("tempo") ?? -1) - (a.number("bpm") ?? -2)) < 0.002,
            let surface = EventSurface.find(window), surface.path == a.str("regionName"),
            (1...192).contains(surface.rows.count), surface.output?.number == 0,
            surface.table.elements("AXSelectedRows").isEmpty
        else {
            throw Problem(
                "revision_window",
                "Use a single stopped background project and the exact exposed Event List with MIDI Out off, no selected event rows and the declared meter and tempo."
            )
        }
        let arrangement = try Arrangement(w)
        let track = try arrangement.target(a)
        let regions = try arrangement.regions()
        func plain(_ name: String) -> String {
            for suffix in ["，已静音", ", muted", ", Muted"] where name.hasSuffix(suffix) {
                return String(name.dropLast(suffix.count))
            }
            return name
        }
        let matches = regions.filter { plain($0.name) == surface.path && $0.kind == "midi" }
        guard track.selected, arrangement.tracks.filter(\.selected).count == 1,
            matches.count == 1, let current = matches.first, current.track.ref == track.ref,
            current.ref == a.str("region"),
            wholeBar(current.start) == a.int("originBar"),
            !["arm", "monitor", "protect", "freeze"].contains(where: { track.controls[$0]?.number == 1 })
        else {
            throw Problem(
                "revision_region", "Require one matching MIDI region at its whole-bar origin on the selected track.")
        }
        return try surface.rows.indices.map { try surface.item($0) }
    }

    func syncNotes(_ a: Obj) throws -> Obj {
        var current = try revisionRows(a)
        let state = NoteRevision.key(current)
        guard state == NoteRevision.key(try revisionRows(a)) else {
            throw Problem("revision_changed", "Event list is unstable. Refresh the note comparison.")
        }
        var end: Int?
        if a.flag("allowTiming") {
            guard let main = arrange,
                let target = try Arrangement(main).regions().first(where: { $0.ref == a.str("region") }),
                let bar = wholeBar(target.end), bar > a.int("originBar")
            else { throw Problem("revision_bounds", "Identify the whole-bar end of this region.") }
            end = bar
            if a.str("action") == "applySync" && a.int("endBar") != bar {
                throw Problem("revision_bounds", "Region end changed.")
            }
        }
        if a.str("action") == "previewSync" {
            return observed(compact(["events": current, "state": state, "endBar": end]))
        }
        guard a.str("action") == "applySync", a.flag("confirm"), state == a.str("state"),
            let moves = a["changes"] as? [Obj], (1...48).contains(moves.count), moves.count * current.count <= 2304
        else {
            throw Problem("revision_guard", "Preview up to 48 edits with at most 2304 row comparisons per pass.")
        }
        let list = try moves.map(NoteRevision.Edit.init)
        var pairs = Set<String>()
        for m in list {
            guard current.indices.contains(m.row), matches(current[m.row].str("Status"), ["音符", "Note"]),
                NoteRevision.Edit.fields[m.field] == nil || a.flag("allowTiming"),
                m.read(current[m.row]) == m.expected, pairs.insert(String(m.row) + m.field).inserted
            else {
                throw Problem("revision_preflight", "An event, base value or target count changed.")
            }
        }
        var complete = 0
        let start = ProcessInfo.processInfo.systemUptime
        do {
            for m in list {
                guard ProcessInfo.processInfo.systemUptime - start < 27,
                    NoteRevision.key(try revisionRows(a)) == NoteRevision.key(current)
                else {
                    throw Problem("revision_changed", "Timed out or another event was edited.")
                }
                let request: Obj = [
                    "action": "set", "project": a.str("project"), "window": a.str("window"), "row": m.row + 1,
                    "timing": NoteRevision.Edit.fields[m.field] != nil, "event": current[m.row].str("event"),
                    "field": m.field,
                    "value": m.value, "silentOnly": true,
                ]
                try ControlMode.checkCooperation()
                let result = try eventCommand(request)
                guard result.str("status") == "verified" else {
                    throw Problem("revision_value", "The current note was not verified. Stop and review the list.")
                }
                let next = try revisionRows(a)
                try NoteRevision.verify(current, next, edit: m)
                current = next
                complete += 1
            }
            guard NoteRevision.key(try revisionRows(a)) == NoteRevision.key(current) else {
                throw Problem("revision_changed", "An event changed during final readback.")
            }
            return verified(
                ["events": current, "state": NoteRevision.key(current), "completed": complete],
                "All changes read back. Unrequested fields and other visible events were preserved. No audition, insertion or project save."
            )
        } catch {
            if Dispatch.writes.isEmpty { throw error }
            return result(
                "partial",
                [
                    "completed": complete, "code": (error as? Problem)?.code ?? "note_sync",
                    "message": "Check the current event list before continuing. No automatic replay.",
                    "retryWithoutInspection": false,
                ])
        }
    }
}
