import AppKit
import Foundation

extension EditPlan {
    /// Only the original interval can be restored, on the same selected
    /// region and with an unchanged post-edit layout. No global undo.
    func inverse(_ updated: EditScene) -> Obj? {
        guard edgeX != nil, index >= 0, scene.layout.lanes.indices.contains(lane),
            scene.layout.lanes[lane].clips.indices.contains(index),
            updated.selected == [lane], updated.selectedRegions.count == 1, let r = updated.selectedRegions.first,
            r.track.index == lane + 1, let first = wholeBar(r.start), let last = wholeBar(r.end),
            let expected = expected.first, updated.layout.meter > 0,
            expected.start == (first - 1) * updated.layout.meter, expected.end == (last - 1) * updated.layout.meter
        else { return nil }
        let old = scene.layout.lanes[lane].clips[index]
        guard let a = old.start, let b = old.end, a % updated.layout.meter == 0, b % updated.layout.meter == 0 else {
            return nil
        }
        return [
            "operation": binding.operation, "project": scene.w.projectRef, "expectedLayout": updated.layout.key,
            "resultLayout": scene.layout.key, "track": r.track.ref, "expectedName": r.track.name, "region": r.ref,
            "fromBar": 1 + a / updated.layout.meter, "toBar": 1 + b / updated.layout.meter,
        ]
    }
}

extension Session {
    func restoreEdit(_ a: Obj) throws -> Obj {
        let scene = try EditScene(self, a)
        try scene.guardWrite(self, a)
        let op = a.str("operation")
        let start = a.int("fromBar")
        let end = a.int("toBar")
        let t = try scene.arrange.target(a)
        guard a.flag("confirm"), scene.layout.key == a.str("expectedLayout"),
            a.str("resultLayout").hasPrefix("layout_"),
            scene.selected == [t.index - 1], scene.selectedRegions.count == 1, let r = scene.selectedRegions.first,
            r.track.ref == t.ref, r.ref == a.str("region"), let from = wholeBar(r.start), let to = wholeBar(r.end),
            (1...99999).contains(start), (1...99999).contains(end), end > start,
            !["freeze", "protect", "arm", "monitor"].contains(where: { t.controls[$0]?.number == 1 })
        else {
            throw Problem(
                "restore_changed",
                "The same selected target, unmodified visible layout and original interval are required.")
        }
        for other in scene.clips where other.track.ref == t.ref && other.ref != r.ref {
            guard let l = wholeBar(other.start), let h = wholeBar(other.end), end <= l || start >= h else {
                throw Problem("restore_collision", "A different region might overlap the old interval.")
            }
        }
        let grid = try BarGrid(regions: scene.clips)
        guard let box = scene.arrange.ruler?.frame, grid.x(start) >= box.minX, grid.x(end) <= box.maxX else {
            throw Problem("restore_bounds", "The original interval is outside the visible ruler.")
        }
        let target: Element
        let x: Double
        if op == "moveToPlayhead" && to - from == end - start {
            target = r.e
            x = grid.x(start)
        } else if op == "trimStart" && to == end && start < from {
            target = try scene.edge(r, op, grid: grid)
            x = grid.x(start)
        } else if op == "trimEnd" && start == from && end > to {
            target = try scene.edge(r, op, grid: grid)
            guard let frame = target.frame else { throw Problem("restore_edge", "Boundary handle disappeared.") }
            x = grid.x(end) - frame.width
        } else {
            throw Problem("restore_type", "This edit does not have a single reversible boundary.")
        }
        let final = try EditScene(self, a)
        try final.guardWrite(self, a)
        guard scene.layout == final.layout, final.selected == scene.selected,
            final.selectedRegions.map(\.ref) == [r.ref],
            let refreshed = final.w.element.at(target.route), refreshed.same(target), refreshed.frame == target.frame
        else {
            throw Problem("restore_changed", "Selection or timeline changed. No restore sent.")
        }
        try ControlMode.checkCooperation()
        try setTimelinePoint(refreshed, x, kind: "restore " + op)
        var consecutive = 0
        var details: Obj = [
            "project": scene.w.projectRef, "beforeLayout": scene.layout.key,
            "expectedLayout": a.str("resultLayout"), "usesHistory": false, "retryWithoutInspection": false,
        ]
        let until = ProcessInfo.processInfo.systemUptime + 2.5
        repeat {
            ms(110)
            guard let observed = try? EditScene(self, a), inputIssue == nil, !app.isHidden, modalWindow == nil,
                observed.bar.toggle("play") == false, observed.bar.toggle("record") == false
            else { break }
            details["afterLayout"] = observed.layout.key
            consecutive = observed.layout.key == a.str("resultLayout") ? consecutive + 1 : 0
            if consecutive >= 2 {
                return verified(
                    details,
                    "The original visible clip layout was observed twice. No global history command, note edit or save was used."
                )
            }
        } while ProcessInfo.processInfo.systemUptime < until
        return sent(details, "The original layout did not settle. Inspect the target without repeating the command.")
    }
}
