import Foundation

// A bounded pass over a single visible Event List. Filters, selection, MIDI
// preview and permission checks stay with the existing per-event operations.
private struct SequenceNote: Equatable {
    let tick: Int, pitch: Int, length: Int, velocity: Int, channel: Int
    init(_ values: [Int], origin: Int, end: Int) throws {
        guard (4...5).contains(values.count), values[0] >= 0, values[0] <= 380_000_000,
            (0...127).contains(values[1]), (1...15360).contains(values[2]), (1...127).contains(values[3]),
            values.count == 4 || (1...16).contains(values[4]),
            origin + values[0] + values[2] <= end
        else {
            throw Problem(
                "sequence_bounds", "Use a region-relative tick, pitch, duration, velocity and optional channel.")
        }
        tick = origin + values[0]
        pitch = values[1]
        length = values[2]
        velocity = values[3]
        channel = values.count == 5 ? values[4] : 1
    }
    init(_ event: Obj, cell: Int) throws {
        guard let p = event["Position"] as? [Int], let l = event["Length"] as? [Int], p.count == 4, l.count == 4,
            event["pitch"] != nil, event["velocity"] != nil, event["ChRaw"] != nil,
            p[0] > 0, (1...4).contains(p[1]), (1...cell).contains(p[3]), p[2] > 0,
            p[2] <= 960 / cell, l[2] >= 0, l[2] < 960 / cell, (0..<cell).contains(l[3])
        else { throw Problem("sequence_layout", "Use only note rows with the exact display division.") }
        tick = (p[0] - 1) * 3840 + (p[1] - 1) * 960 + (p[2] - 1) * cell + p[3] - 1
        length = l[0] * 3840 + l[1] * 960 + l[2] * cell + l[3]
        pitch = event.int("pitch")
        channel = event.int("ChRaw")
        velocity = event.int("velocity")
    }
    var key: String { "\(tick)/\(pitch)/\(length)/\(velocity)/\(channel)" }
    func overlaps(_ b: Self) -> Bool {
        pitch == b.pitch && channel == b.channel && tick < b.tick + b.length && b.tick < tick + length
    }
    func row(_ origin: Int) -> [Int] { [tick - origin, pitch, length, velocity, channel] }
}
extension Session {
    func eventSequence(_ a: Obj) throws -> Obj {
        let first = try EventMutation(self, a)
        let division = a.int("division")
        guard [4, 8, 16, 32, 64].contains(division), let left = wholeBar(first.region.start),
            let right = wholeBar(first.region.end),
            try Toolbar(first.win).snapshot().str("meter") == "4/4", left >= 1, right > left,
            first.list.table.elements("AXSelectedRows").isEmpty,
            !first.notes.contains(where: { $0.flag("selected") }),
            first.head.tick >= 0
        else {
            throw Problem(
                "sequence_context",
                "Expose a unique whole-bar 4/4 region and unselected Event List with MIDI Out off.")
        }
        let origin = (left - 1) * 3840
        let end = (right - 1) * 3840
        let cell = 3840 / division
        let remove = a["remove"] as? [Obj] ?? []
        let rows = a["noteRows"] as? [[Int]] ?? []
        guard (1...12).contains(remove.count + rows.count), first.notes.count + rows.count - remove.count <= 192,
            remove.isEmpty || first.notes.count > remove.count
        else {
            throw Problem("sequence_count", "Use up to 12 changes and keep at least one event when deleting.")
        }
        let notes = try first.notes.map { try SequenceNote($0, cell: cell) }
        let added = try rows.map { try SequenceNote($0, origin: origin, end: end) }
        if !added.isEmpty { _ = try first.createButton() }
        var delete = [Int]()
        var expected = notes
        for old in remove {
            let i = old.int("row") - 1
            guard first.notes.indices.contains(i), first.notes[i].str("event") == old.str("event"),
                !delete.contains(i),
                notes.filter({ $0 == notes[i] }).count == 1
            else { throw Problem("sequence_row", "Refresh each unique original row.") }
            _ = try first.deleteAction(i)
            delete.append(i)
        }
        delete.sort(by: >)
        for i in delete { expected.remove(at: i) }
        for note in added {
            guard !expected.contains(where: { $0.overlaps(note) }) else {
                throw Problem("sequence_collision", "Same-pitch/channel overlap.")
            }
            expected.append(note)
        }
        let summary: Obj = [
            "plan": first.proof, "before": notes.count, "inserts": added.count, "deletes": delete.count,
            "target": first.region.name, "originalTick": first.head.tick, "after": expected.count,
            "scope": "Visible note rows only. Stops at the first unverified step. No playback or automatic save.",
        ]
        if a.str("action") == "previewSequence" { return observed(summary) }
        guard a.str("action") == "applySequence", a.flag("confirm"), a.str("plan") == first.proof else {
            throw Problem("sequence_plan", "Preview the current list and confirm the same sequence.")
        }
        let client = getppid()
        let cancelled = OperationCancellation()
        let start = ProcessInfo.processInfo.systemUptime
        var current = first
        var completed = 0
        var actual = notes
        var owned = first.head.tick
        func same(_ state: EventMutation) throws {
            guard state.head.tick == owned, NoteRevision.key(state.notes) == NoteRevision.key(current.notes),
                state.list.table.elements("AXSelectedRows").isEmpty
            else {
                throw Problem("sequence_conflict", "User position, notes or row selection changed.")
            }
        }
        func verify() throws -> EventMutation {
            if client <= 1 || client != getppid() || cancelled.cancelled
                || ProcessInfo.processInfo.systemUptime - start > 64
            {
                throw Problem("sequence_cancelled", "Stopped between note operations. Review completed edits.")
            }
            try ControlMode.checkCooperation()
            let next = try EventMutation(self, a)
            try same(next)
            return next
        }
        func restore() throws {
            let state = try EventMutation(self, a)
            guard state.head.tick == owned else {
                throw Problem("sequence_takeover", "Playhead moved independently.")
            }
            if owned != first.head.tick {
                _ = try state.head.change(to: first.head.tick, in: state.win, session: self, coarse: true)
                owned = first.head.tick
            }
            guard try EventMutation(self, a).head.tick == first.head.tick else {
                throw Problem("sequence_position", "Review playhead.")
            }
        }
        func perform(_ row: Int?, _ note: SequenceNote?) throws {
            var next = try verify()
            var args = a.filter {
                ["track", "region", "regionName", "project", "window", "division"].contains($0.key)
            }
            if let note {
                if note.tick != owned {
                    _ = try next.head.change(to: note.tick, in: next.win, session: self, coarse: true)
                    owned = note.tick
                    next = try verify()
                }
                args["action"] = "previewInsert"
                args["absoluteTick"] = note.tick
                args["note"] = [
                    "pitch": note.pitch, "velocity": note.velocity, "durationTicks": note.length,
                    "channel": note.channel,
                ]
            } else if let i = row {
                guard next.notes.indices.contains(i) else { throw Problem("sequence_row", "Missing original note.") }
                args["action"] = "previewDelete"
                args["row"] = i + 1
                args["event"] = next.notes[i].str("event")
            }
            let preview = try eventMutation(args)
            guard preview.str("status") == "observed", !preview.str("plan").isEmpty else {
                throw Problem("sequence_stale", "Preflight failed.")
            }
            _ = try verify()
            args["plan"] = preview.str("plan")
            args["action"] = row == nil ? "insert" : "delete"
            args["confirm"] = true
            let changed = try eventMutation(args)
            guard changed.str("status") == "verified" else {
                throw Problem("sequence_readback", "Review last note.", changed)
            }
            if let note { actual.append(note) } else if let i = row { actual.remove(at: i) }
            current = try EventMutation(self, a)
            let parsed = try current.notes.map { try SequenceNote($0, cell: cell) }
            guard current.head.tick == owned, parsed.map({ $0.key }).sorted() == actual.map({ $0.key }).sorted()
            else {
                throw Problem("sequence_readback", "An unrequested note changed.")
            }
            completed += 1
        }
        do {
            for index in delete { try perform(index, nil) }
            for note in added { try perform(nil, note) }
            try restore()
            let last = try verify()
            var undo = [Obj]()
            for n in added {
                let candidates = try last.notes.indices.filter { try SequenceNote(last.notes[$0], cell: cell) == n }
                guard candidates.count == 1, let i = candidates.first else {
                    throw Problem("sequence_undo", "Unclear resulting event identity.")
                }
                undo.append(["row": i + 1, "event": last.notes[i].str("event")])
            }
            let reversed: Obj = ["remove": undo, "noteRows": delete.reversed().map { notes[$0].row(origin) }]
            return verified(
                compact([
                    "restoreSequence": notes.isEmpty ? nil : reversed,
                    "requiresPreviousVersionToClear": notes.isEmpty,
                    "completed": completed, "afterCount": last.notes.count,
                    "inLogic": true, "savedByLogic": false, "playheadRestored": true,
                    "audition": false, "retryWithoutInspection": false,
                ]),
                "The selected region, all visible note values and the original playhead tick were read back.")
        } catch {
            if Dispatch.writes.isEmpty { throw error }
            let restored = (try? restore()) != nil
            return result(
                "partial",
                [
                    "completed": completed, "before": notes.count, "playheadRestored": restored,
                    "code": (error as? Problem)?.code ?? "sequence",
                    "message": (error as? Problem)?.message ?? "Inspect the current list.",
                    "retryWithoutInspection": false,
                ])
        }
    }
}
