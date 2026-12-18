import AppKit

/// A single visible event can be added or removed without simulated input.
/// This deliberately does not open the list or change its filters.
struct EventMutation {
    let win: Window, list: EventSurface, notes: [Obj], head: MusicalClock
    let region: Region
    let proof: String
    static func fingerprint(_ o: Obj) throws -> String {
        let clean = o.filter { !["event", "row", "selected"].contains($0.key) }
        return studioDigest(try JSONSerialization.data(withJSONObject: clean, options: .sortedKeys))
    }
    static func difference(_ before: [Obj], _ after: [Obj]) throws -> Int {
        guard after.count == before.count + 1 else {
            throw Problem("note_count", "Expected exactly one event difference.")
        }
        let a = try before.map(fingerprint)
        let b = try after.map(fingerprint)
        let candidates = b.indices.filter { i in
            var remaining = b
            remaining.remove(at: i)
            return remaining == a
        }
        guard candidates.count == 1, let i = candidates.first else {
            throw Problem("note_identity", "The event delta is not unique. Inspect the complete list.")
        }
        return i
    }
    init(_ s: Session, _ a: Obj) throws {
        s.refresh()
        let w = try s.allowProjectWrite(a, stopRequired: true)
        let project = try Arrangement(w)
        let t = try project.target(a)
        let clips = try project.regions()
        let label = try a.require("regionName")
        let matching = clips.filter {
            $0.kind == "midi" && [label, label + "，已静音", label + ", muted", label + ", Muted"].contains($0.name)
        }
        guard s.inputIssue == nil, !s.app.isHidden, !ControlMode.interactive, !w.temporaryProject,
            s.soleSurfaceProject(w),
            try w.key == a.require("window"), try Toolbar(w).toggle("record") == false,
            t.selected, project.tracks.filter(\.selected).count == 1, matching.count == 1, let clip = matching.first,
            clip.ref == a.str("region"), clip.track.ref == t.ref, clip.selected, clips.filter(\.selected).count == 1,
            !["arm", "monitor", "freeze", "protect"].contains(where: { t.controls[$0]?.number == 1 }),
            let current = EventSurface.find(w), current.path == label, current.output?.number == 0,
            current.group.children.contains(where: {
                $0.role == "AXCheckBox" && matches($0.label, ["音符", "Note", "Notes"]) && $0.number == 1
            }),
            current.rows.count <= 192
        else {
            throw Problem(
                "note_target",
                "Use one selected, uniquely named MIDI region on the selected track. Show Notes in the matching Event List and turn MIDI Out off."
            )
        }
        let rows = try current.rows.indices.map { try current.item($0) }
        let clock = try MusicalClock(w)
        let args = a.filter { !["action", "confirm", "plan"].contains($0.key) }
        let state: Obj = [
            "arguments": args, "playhead": clock.token, "events": rows, "region": clip.item(), "track": t.ref,
            "document": w.document,
        ]
        proof = "event_" + studioDigest(try JSONSerialization.data(withJSONObject: state, options: .sortedKeys))
        notes = rows
        win = w
        list = current
        head = clock
        region = clip
    }
    func createButton() throws -> Element {
        let buttons = list.group.children.filter {
            $0.role == "AXButton" && matches($0.label, ["创建新事件", "Create New Event", "Create new event"])
        }
        let choices = list.group.children.filter {
            $0.role == "AXPopUpButton" && matches($0.string("AXValue"), ["音符", "Note"])
        }
        guard buttons.count == 1, let button = buttons.first, button.enabled, button.actions.contains("AXPress"),
            choices.count == 1, notes.count < 192
        else { throw Problem("note_button", "Require one visible Create New Event button with event type Note.") }
        return button
    }
    func deleteAction(_ i: Int) throws -> String {
        guard list.rows.indices.contains(i) else { throw Problem("note_row", "Refresh the row.") }
        let allowed = [
            "AXDelete", "Name:删除\nTarget:0x0\nSelector:(null)", "Name:Delete\nTarget:0x0\nSelector:(null)",
        ]
        let actions = list.rows[i].actions.filter { allowed.contains($0) }
        guard actions.count == 1, let action = actions.first else {
            throw Problem("note_delete", "No unambiguous delete action on this row.")
        }
        return action
    }
}
extension Session {
    func eventMutation(_ a: Obj) throws -> Obj {
        let action = a.str("action")
        let creating = action == "previewInsert" || action == "insert"
        let planArgs = a.merging(["mode": creating ? "insert" : "delete"]) { _, v in v }
        func read() throws -> EventMutation { try EventMutation(self, planArgs) }
        let first = try read()
        guard first.list.table.elements("AXSelectedRows").isEmpty,
            !first.notes.contains(where: { $0.flag("selected") })
        else {
            throw Problem("note_selection", "Start with no selected Event List rows.")
        }
        var expected = first.notes
        var target = first.head.info
        let index = a.int("row") - 1
        if creating {
            _ = try first.createButton()
            let bar = try Toolbar(first.win).snapshot()
            guard let left = wholeBar(first.region.start), let end = wholeBar(first.region.end),
                bar.str("meter") == "4/4",
                first.head.tick == a.int("absoluteTick", -1), left >= 1, end > left,
                first.head.tick >= (left - 1) * 3840, first.head.tick < (end - 1) * 3840
            else {
                throw Problem("note_range", "Use the verified playhead tick inside a whole-bar 4/4 region.")
            }
            let tick = first.head.tick
            let grid = a.int("division", 16)
            guard [4, 8, 16, 32, 64].contains(grid) else {
                throw Problem("note_division", "Choose the exact visible grid.")
            }
            let cell = 3840 / grid
            target["expectedPosition"] = [
                tick / 3840 + 1, tick / 960 % 4 + 1, (tick % 960) / cell + 1, tick % cell + 1,
            ]
            if let note = a["note"] as? Obj {
                let dur = note.int("durationTicks")
                guard (1...15360).contains(dur), (0...127).contains(note.int("pitch", -1)),
                    (1...127).contains(note.int("velocity")), (1...16).contains(note.int("channel")),
                    tick + dur <= (end - 1) * 3840
                else {
                    throw Problem(
                        "note_value", "Use MIDI pitch, velocity, channel and a duration inside this region.")
                }
                let wanted = [dur / 3840, dur / 960 % 4, (dur % 960) / cell, dur % cell]
                target["note"] = note
                target["expectedLength"] = wanted
                for row in first.notes
                where row.int("pitch", -1) == note.int("pitch") && row.int("ChRaw") == note.int("channel") {
                    guard let p = row["Position"] as? [Int], let l = row["Length"] as? [Int], p.count == 4,
                        l.count == 4
                    else { throw Problem("note_collision", "Unreadable neighboring note.") }
                    let at = (p[0] - 1) * 3840 + (p[1] - 1) * 960 + (p[2] - 1) * cell + p[3] - 1
                    let until = at + l[0] * 3840 + l[1] * 960 + l[2] * cell + l[3]
                    guard until <= tick || tick + dur <= at else {
                        throw Problem("note_collision", "Same pitch/channel overlaps an existing note.")
                    }
                }
            }
        } else {
            guard first.notes.indices.contains(index), first.notes[index].str("event") == a.str("event"),
                first.notes[index]["pitch"] != nil, first.notes.count > 1
            else {
                throw Problem("note_delete", "Pick one exact note. Keep at least one event to retain this region.")
            }
            _ = try first.deleteAction(index)
            target = expected.remove(at: index)
        }
        let summary: Obj = [
            "plan": first.proof, "target": target, "beforeCount": first.notes.count,
            "scope":
                "Single native Event List change. With note, write and verify its four fields. Omit note to retain Logic's current defaults. No playback, import or save.",
        ]
        if action.hasPrefix("preview") { return observed(summary) }
        guard a.flag("confirm"), a.str("plan") == first.proof else {
            throw Problem("note_plan", "Confirm the exact latest event preview.")
        }
        let ready = try read()
        guard ready.proof == first.proof else { throw Problem("note_changed", "Event list or playhead changed.") }
        if creating {
            try ready.createButton().action()
        } else {
            let row = ready.list.rows[index]
            try row.set(true, attr: "AXSelected")
            ms(65)
            let picked = try read()
            guard picked.notes.indices.filter({ picked.notes[$0].flag("selected") }) == [index],
                NoteRevision.key(picked.notes) == NoteRevision.key(ready.notes), picked.head.token == first.head.token
            else { throw Problem("note_selection", "Could not isolate this row. No deletion dispatched.") }
            try picked.list.rows[index].action(picked.deleteAction(index))
        }
        ms(145)
        let changed = try read()
        var result = summary
        result["afterCount"] = changed.notes.count
        result["retryWithoutInspection"] = false
        if creating {
            let added = try EventMutation.difference(first.notes, changed.notes)
            let row = changed.notes[added]
            result["inserted"] = row
            guard row["pitch"] != nil, row["Position"] as? [Int] == target["expectedPosition"] as? [Int] else {
                return sent(result, "Check the new event and timeline position.")
            }
        } else {
            guard try EventMutation.difference(changed.notes, first.notes) == index else {
                return sent(result, "Check which row was removed.")
            }
            result["removed"] = target
        }
        let selected = changed.notes.indices.filter { changed.notes[$0].flag("selected") }
        if !selected.isEmpty {
            guard selected.count == 1, let i = selected.first,
                !creating || changed.notes[i].str("event") == ((result["inserted"] as? Obj)?.str("event"))
            else {
                return sent(result, "Check the resulting selection.")
            }
            try changed.list.rows[i].set(false, attr: "AXSelected")
            ms(70)
        }
        let end = try read()
        guard NoteRevision.key(end.notes) == NoteRevision.key(changed.notes),
            end.list.table.elements("AXSelectedRows").isEmpty, end.head.token == first.head.token
        else {
            return sent(result, "The final selection, event list or playhead changed.")
        }
        if creating {
            var active = end
            var row = try EventMutation.difference(first.notes, active.notes)
            if let note = a["note"] as? Obj, let wanted = target["expectedLength"] as? [Int] {
                guard let before = active.notes[row]["Length"] as? [Int], before.count == 4 else {
                    throw Problem("note_duration", "Inspect the new length.")
                }
                let labels = ["lengthBars", "lengthBeats", "lengthDivisions", "lengthTicks"]
                let order = wanted.indices.sorted { wanted[$0] - before[$0] > wanted[$1] - before[$1] }
                var fields = order.filter { wanted[$0] != before[$0] }.map { (labels[$0], wanted[$0]) }
                fields += [
                    ("channel", note.int("channel")), ("velocity", note.int("velocity")),
                    ("pitch", note.int("pitch")),
                ]
                var count = 0
                for (field, value) in fields {
                    let n = active.notes[row]
                    let actual = field == "channel" ? n.int("ChRaw") : n.int(field, -1)
                    if actual == value { continue }
                    let args: Obj = [
                        "action": "set", "window": first.win.key, "project": first.win.projectRef, "row": row + 1,
                        "event": n.str("event"), "field": field, "value": value, "silentOnly": true,
                        "timing": field.hasPrefix("length"),
                    ]
                    guard inputIssue == nil, !app.isHidden, try eventCommand(args).str("status") == "verified" else {
                        throw Problem(
                            "note_insert_field", "Inspect the inserted event before continuing.",
                            ["field": field, "completedFields": count])
                    }
                    active = try read()
                    row = try EventMutation.difference(first.notes, active.notes)
                    guard active.head.token == first.head.token, active.list.table.elements("AXSelectedRows").isEmpty
                    else { throw Problem("note_changed", "Review selection and current position.") }
                    count += 1
                }
                let x = active.notes[row]
                guard x.int("ChRaw") == note.int("channel"), x.int("pitch", -1) == note.int("pitch"),
                    x.int("velocity") == note.int("velocity"), x["Length"] as? [Int] == wanted,
                    x["Position"] as? [Int] == target["expectedPosition"] as? [Int]
                else {
                    throw Problem("note_readback", "A field of the inserted note differs. Re-read the list.")
                }
                result["completedFields"] = count
            }
            result["inserted"] = active.notes[row]
        }
        result["rowsDeselected"] = true
        result["audition"] = false
        return verified(
            result,
            "One specific note changed the row count by one. Every other visible event and the playhead matched on readback."
        )
    }
}
