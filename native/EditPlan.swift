import AppKit
import Foundation

struct EditPlan {
    let scene: EditScene, binding: EditBinding
    let lane: Int, index: Int
    let expected: [EditLayout.Clip]
    let plan: String
    let data: Obj
    let button: Element?
    let edgeX: Double?
    init(_ s: Session, _ a: Obj) throws {
        let current = try EditScene(s, a)
        try current.guardWrite(s, a)
        let op = try a.require("operation")
        if op == "moveToBar" && a.str("route") == "assignment" {
            throw Problem("edit_bar", "An absolute bar move needs the direct route.")
        }
        let command = try EditBinding.find(op == "moveToBar" ? "moveToPlayhead" : op)
        let track = try current.arrange.target(a)
        let row = track.index - 1
        let grouping = ["folderStack", "summingStack"].contains(op)
        let structural = grouping || ["flattenStack", "deleteEmptyTrack"].contains(op)
        if grouping {
            let ids = a.strings("stackTracks")
            guard (2...32).contains(ids.count), current.selected == Array(row..<(row + ids.count)),
                current.selected.map({ current.arrange.tracks[$0].ref }) == ids,
                current.selected.allSatisfy({ i in
                    let controls = current.arrange.tracks[i].controls
                    return controls["stack"] == nil
                        && !["freeze", "protect", "arm", "monitor"].contains(where: { controls[$0]?.number == 1 })
                })
            else {
                throw Problem(
                    "edit_group", "List 2–32 consecutive selected, writable, unstacked headers, first to last.")
            }
        }
        guard !a.str("expectedName").isEmpty, grouping || current.selected == [row], !track.name.isEmpty,
            track.controls["select"]?.number == 1
        else {
            throw Problem("edit_selection", "Select exactly the named target track first, then refresh its token.")
        }
        if structural {
            guard a.str("route") == "assignment", current.selectedRegions.isEmpty,
                current.w.element.ref("AXCloseButton")?.bool("AXEdited") == false,
                try Archive.matches(a.require("checkpoint"), current.w)
            else {
                throw Problem(
                    "edit_structure",
                    "Require one saved layout, a fresh disk checkpoint, an attested assignment and no selected regions."
                )
            }
            if !grouping {
                guard current.layout.lanes[row].clips.isEmpty, current.layout.lanes.count > 1,
                    current.layout.lanes.filter({ $0.name == track.name }).count == 1
                else {
                    throw Problem(
                        "edit_empty", "Require a unique empty track or expanded parent and at least one other header."
                    )
                }
                if op == "deleteEmptyTrack" {
                    guard a.flag("allowDelete"), track.controls["stack"] == nil else {
                        throw Problem(
                            "edit_delete", "Only a non-parent empty track may be removed with explicit consent.")
                    }
                } else if track.controls["stack"]?.number != 1 {
                    throw Problem("edit_stack", "Expand the exact parent before flattening and verify the children.")
                }
            }
        }
        let cs = track.controls
        guard !["freeze", "protect", "arm", "monitor"].contains(where: { cs[$0]?.number == 1 }) else {
            throw Problem("edit_protected", "Editing a frozen, protected, monitored or armed track is blocked.")
        }
        let selected = current.selectedRegions
        var item: Region?
        if command.clip {
            guard selected.count == 1, let r = selected.first, r.track.ref == track.ref, r.ref == a.str("region")
            else {
                throw Problem(
                    "edit_selection",
                    "Supply the exact selected region and ensure it alone is selected on the target track.")
            }
            item = r
        } else if a["region"] != nil {
            throw Problem("edit_selection", "This is a track-level action. Omit region.")
        }
        if op == "captureMIDI" {
            guard a.flag("captureExisting"),
                current.arrange.tracks.allSatisfy({
                    $0.controls["arm"]?.number != 1 && $0.controls["monitor"]?.number != 1
                }),
                current.transport["cycle"] as? Bool == false,
                current.clips.contains(where: { $0.track.ref == track.ref && $0.kind == "midi" })
                    || a.flag("instrumentConfirmed")
            else {
                throw Problem(
                    "flashback_guard",
                    "Confirm ownership of buffered MIDI, target instrument, Cycle off and no armed or monitored tracks. This operation never sends performance notes."
                )
            }
        }
        let assigned = a.str("route") == "assignment"
        let trim = ["trimStart", "trimEnd"].contains(op)
        let at: Int?
        if (trim || op == "moveToBar") && !assigned {
            let bar = a.int("bar")
            guard (1...9999).contains(bar) else {
                throw Problem("edit_bar", "A boundary edit needs the new whole bar.")
            }
            at = (bar - 1) * current.layout.meter
        } else {
            guard a["bar"] == nil else {
                throw Problem("edit_bar", "Only direct trim actions take bar. Other edits use the current playhead.")
            }
            at = current.head
        }
        let clipIndex = (item?.index ?? 0) - 1
        let result = try current.layout.predict(command.operation, lane: row, index: clipIndex, at: at)
        var element: Element?
        var x: Double?
        var descriptor = current.header
        if structural {
            descriptor["checkpoint"] = a.str("checkpoint")
            descriptor["stackTracks"] = a.strings("stackTracks")
            descriptor["allowDelete"] = a.flag("allowDelete")
            descriptor["scope"] =
                "One declared assignment. Verifies visible headers and region layout only. Save and verify routing, automation and group membership separately."
        }
        descriptor["operation"] = op
        descriptor["track"] = track.ref
        descriptor["name"] = track.name
        descriptor["region"] = item?.ref
        descriptor["expected"] = result.map(\.item)
        descriptor["route"] = assigned ? "assignment" : (trim ? "boundary" : "control")
        descriptor["dirty"] = current.w.element.ref("AXCloseButton")?.bool("AXEdited")
        descriptor["position"] = current.transport.str("position")
        descriptor["before"] = item?.item()
        if assigned {
            try command.check(s, a)
            descriptor["assignment"] = command.info
            descriptor["binding"] = a.str("binding")
        } else if command.operation == "moveToPlayhead", let item {
            let grid = try BarGrid(regions: current.clips)
            guard let start = wholeBar(item.start), let end = wholeBar(item.end), end > start,
                let destination = op == "moveToBar" ? a.int("bar") : current.headBar,
                item.e.canSet("AXPosition"), let f = item.e.frame, let ruler = current.arrange.ruler?.frame,
                abs(f.minX - grid.x(start)) <= 1.1, abs(f.maxX - grid.x(end)) <= 1.1,
                grid.x(destination) >= ruler.minX, grid.x(destination + end - start) <= ruler.maxX
            else {
                throw Problem(
                    "edit_move",
                    "Use a writable whole-bar region and a whole-bar destination inside the visible ruler.")
            }
            element = item.e
            x = grid.x(destination)
            descriptor["route"] = "position"
            descriptor["destinationBar"] = destination
            descriptor["geometry"] = [grid.scale, grid.firstX, f.minX, f.minY, f.width, grid.x(destination)]
        } else if trim, let item {
            let grid = try BarGrid(regions: current.clips)
            let handle = try current.edge(item, op, grid: grid)
            let newEdge = grid.x(a.int("bar"))
            guard let box = handle.frame, let rect = current.arrange.ruler?.frame, newEdge > rect.minX,
                newEdge < rect.maxX
            else {
                throw Problem("edit_bounds", "The requested edge is outside the visible ruler.")
            }
            let nextX = op == "trimStart" ? newEdge : newEdge - box.width
            guard abs(nextX - box.minX) >= 2 else { throw Problem("edit_precision", "Increase timeline resolution.") }
            element = handle
            x = nextX
            descriptor["bar"] = a.int("bar")
            descriptor["geometry"] = [grid.scale, grid.firstX, box.minX, box.minY, box.width, nextX]
        } else {
            element = try current.control(op)
        }
        if let element {
            descriptor["control"] = element.toItem(current.w).str("ref")
        }
        let bytes = try JSONSerialization.data(
            withJSONObject: descriptor, options: [.sortedKeys, .withoutEscapingSlashes])
        let key = "edit_" + String(studioDigest(bytes).prefix(32))
        descriptor["plan"] = key
        descriptor["timeBase"] = "zero-based quarter notes for from/to, Logic bars start at 1"
        descriptor["scope"] =
            "One selected target in a stopped, named project without a pending edit. No application activation or automatic retry."
        if op == "captureMIDI" {
            descriptor["warning"] =
                "Logic chooses the buffered performance. MIDI may include other input. Check the resulting notes before continuing."
        }
        if op == "split" {
            descriptor["warning"] =
                "Notes across the cut follow Logic's split preference. Inspect any modal prompt manually."
        }
        scene = current
        binding = command
        lane = row
        index = clipIndex
        expected = result
        button = element
        edgeX = x
        data = descriptor
        plan = key
    }

    func perform(_ s: Session, _ a: Obj) throws -> Obj {
        guard a.flag("confirm"), a.str("plan") == plan else {
            throw Problem("edit_stale", "Use the unchanged, current edit preview.")
        }
        if a.str("operation") == "split" && !a.flag("allowSplit") {
            throw Problem("edit_split", "Confirm the planned split and note boundary behavior with allowSplit=true.")
        }
        try scene.guardWrite(s, a)
        try ControlMode.checkCooperation()
        if let el = button {
            guard let actual = scene.w.element.at(el.route), actual.same(el),
                actual.toItem(scene.w).str("ref") == data.str("control")
            else {
                throw Problem("edit_control", "Toolbar or boundary changed after preview.")
            }
            if let edgeX {
                try setTimelinePoint(actual, edgeX, kind: binding.operation)
            } else {
                try actual.action()
            }
        } else {
            try binding.check(s, a)
            let port = try binding.route(s, a)
            try binding.transmit(to: port.ref)
        }
        var output = data
        output["beforeLayout"] = scene.layout.key
        output["retryWithoutInspection"] = false
        var last: EditLayout?
        var stable: EditLayout?
        let stopAt = ProcessInfo.processInfo.systemUptime + 2.5
        repeat {
            ms(95)
            s.refresh()
            guard s.windowsAccessible, s.modalWindow == nil, s.inputIssue == nil, !s.app.isHidden,
                s.projectKey == scene.w.projectRef,
                s.arrange?.key == scene.w.key
            else { break }
            guard let next = try? EditScene(s, a), next.w.projectRef == scene.w.projectRef,
                s.soleSurfaceProject(next.w), s.modalWindow == nil, next.bar.toggle("record") == false,
                next.bar.toggle("play") == false
            else { break }
            last = next.layout
            output["afterLayout"] = next.layout.key
            output["afterCount"] = next.layout.count
            let selection = next.selected
            let which = selection.count == 1 ? selection.first : nil
            if ["folderStack", "summingStack"].contains(binding.operation) {
                guard next.arrange.tracks.indices.contains(lane),
                    next.arrange.tracks[lane].controls["stack"]?.number == 1
                else { continue }
            }
            if let evidence = scene.layout.proof(
                next.layout, op: binding.operation, lane: lane, index: index,
                expected: expected, selectedLane: which)
            {
                if stable != next.layout {
                    stable = next.layout
                    continue
                }
                output["result"] = evidence
                output["changed"] = true
                if let track = which { output["selectedTrack"] = next.arrange.tracks[track].ref }
                output["selectedRegions"] = next.selectedRegions.map(\.ref)
                if edgeX != nil {
                    output["_restore"] = inverse(next)
                    output["historyWarning"] =
                        "Geometry changes can be recorded differently by Logic. Prefer the exact receipt to global undo."
                } else {
                    output["historyGuard"] = ["expectedLayout": next.layout.key, "resultLayout": scene.layout.key]
                }
                return verified(
                    output,
                    "The intended visible layout change was read back. Refresh references after every edit. No save was sent."
                )
            }
        } while ProcessInfo.processInfo.systemUptime < stopAt
        if let last { output["changed"] = last.key != scene.layout.key }
        if s.modalWindow != nil { output["dialog"] = true }
        return sent(
            output,
            "One edit sent. The complete expected layout was not verified. Inspect the project and do not retry automatically."
        )
    }
}

extension Session {
    func edit(_ a: Obj) throws -> Obj {
        switch a.str("action") {
        case "inspect": return try EditScene(self, a).describe(self, a)
        case "restore": return try restoreEdit(a)
        case "preview": return observed(try EditPlan(self, a).data)
        case "apply":
            let initial = try EditPlan(self, a)
            guard initial.plan == a.str("plan"), a.flag("confirm") else {
                throw Problem("edit_stale", "Refresh the project and preview the exact edit.")
            }
            let final = try EditPlan(self, a)
            return try final.perform(self, a)
        default: throw Problem("edit_operation", "Choose inspect, preview or apply.")
        }
    }
}
