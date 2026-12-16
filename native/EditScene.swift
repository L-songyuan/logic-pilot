import AppKit
import Foundation

/// A fresh scene is obtained before every dispatch. No stored AX path is
/// trusted across edits. Never open a toolbar or change selection here.
struct EditScene {
    let w: Window, arrange: Arrangement, clips: [Region], bar: Toolbar, transport: Obj
    let layout: EditLayout, head: Int?
    var selected: [Int] { arrange.tracks.indices.filter { arrange.tracks[$0].selected } }
    var selectedRegions: [Region] { clips.filter(\.selected) }
    var headBar: Int? {
        guard let head, layout.meter > 0, head % layout.meter == 0 else { return nil }
        return head / layout.meter + 1
    }
    init(_ session: Session, _ a: Obj) throws {
        session.refresh()
        let target = try session.checkProject(a)
        let map = try Arrangement(target)
        let regions = try map.regions()
        let toolbar = try Toolbar(target)
        let t = toolbar.snapshot()
        let meter = EditLayout.beats(t.str("meter"))
        w = target
        arrange = map
        clips = regions
        bar = toolbar
        transport = t
        layout = EditLayout(map.tracks, regions: regions, meter: meter)
        let position = compact([
            "bar": t["position.bar"], "beat": t["position.beat"], "division": t["position.division"],
            "tick": t["position.tick"],
        ])
        head = EditLayout.unit(position, meter: meter)
    }
    var header: Obj {
        compact([
            "project": w.projectRef, "layout": layout.key, "clipCount": layout.count, "tracks": layout.lanes.count,
            "selectedTracks": selected.map { arrange.tracks[$0].ref }, "selectedRegions": selectedRegions.map(\.ref),
            "bar": transport["position.bar"], "beat": transport["position.beat"], "meter": transport["meter"],
            "tempo": transport["tempo"],
        ])
    }
    func control(_ op: String) throws -> Element {
        let list: [Element]
        switch op {
        case "split":
            let id = "toolBar/splitByPlayhead"
            list = w.element.children.filter { $0.identifier == id }
        case "captureMIDI":
            list = [try bar.control("capture")]
        case "duplicateTrack":
            guard
                let area = w.element.children.first(where: {
                    $0.role == "AXGroup" && matches($0.desc, ["轨道", "Tracks", "音轨"])
                })
            else {
                throw Problem("edit_area", "Expose Tracks in the project window.")
            }
            list = area.all(
                7, limit: 1200,
                descend: { !["AXLayoutItem", "AXLayoutArea", "AXTable", "AXOutline", "AXList"].contains($0.role) },
                {
                    if $0.role != "AXButton" { return false }
                    let text = norm($0.label)
                    return ["使用重复设置新建轨道", "New Track with Duplicate Settings", "New Track With Duplicate Settings"]
                        .contains {
                            text == norm($0) || text == norm($0) + "⌘d"
                        }
                })
        default:
            throw Problem(
                "edit_route", "No exposed button for this operation. Use a confirmed named controller assignment.")
        }
        guard list.count == 1, let el = list.first, el.role == "AXButton", el.enabled, el.actions.contains("AXPress"),
            !el.actions.contains("AXShowMenu")
        else {
            throw Problem(
                "edit_control",
                "The dedicated control is hidden, disabled or ambiguous. Do not activate a window or fall back to a key."
            )
        }
        return el
    }
    func guardWrite(_ s: Session, _ a: Obj) throws {
        let target = try s.allowProjectWrite(a, stopRequired: true)
        guard !ControlMode.interactive, !s.app.isActive, !s.app.isHidden,
            target.key == w.key, s.soleSurfaceProject(w), bar.toggle("record") == false,
            !w.temporaryProject, w.file != nil, w.element.bool("AXMinimized") != true
        else {
            throw Problem(
                "edit_project", "Use one named, stopped, inactive project in background mode. Do not raise it.")
        }
        let f = s.focus
        guard let f,
            (f.role == "AXGroup" && matches(f.desc, ["轨道", "Tracks", "音轨", "轨道内容", "Tracks contents"]))
                || f.same(arrange.header) || arrange.content.map({ f.isInside($0) }) == true
                || (f.role == "AXLayoutItem"
                    && (arrange.tracks.contains { f.same($0.row) } || clips.contains { f.same($0.e) }))
        else {
            throw Problem("edit_focus", "The Tracks area must already be the focused editing context.")
        }
        let visible = arrange.tracks
        guard visible.count <= 300, clips.count <= 1500, !visible.isEmpty else {
            throw Problem("edit_size", "Too many visible tracks or regions to verify safely.")
        }
    }
    func describe(_ session: Session, _ args: Obj) -> Obj {
        var data = header
        do {
            try guardWrite(session, args)
            data["ready"] = true
        } catch let p as Problem {
            data["ready"] = false
            data["blockedBy"] = p.code
            data["reason"] = p.message
        } catch { data["ready"] = false }
        var native = [String]()
        for op in ["split", "duplicateTrack", "captureMIDI"] where (try? control(op)) != nil {
            native.append(op)
        }
        if let r = selectedRegions.first, selectedRegions.count == 1, let grid = try? BarGrid(regions: clips) {
            for op in ["trimStart", "trimEnd"] where (try? edge(r, op, grid: grid)) != nil { native.append(op) }
            if r.e.canSet("AXPosition") {
                native.append("moveToBar")
                if headBar != nil { native.append("moveToPlayhead") }
            }
            data["grid"] = grid.summary
        }
        data["availableControls"] = native
        data["scope"] =
            "Visible Tracks arrangement. Exposed controls still require an exact preview. No menu, focus change, playback or import."
        return observed(data)
    }
    func edge(_ r: Region, _ op: String, grid: BarGrid) throws -> Element {
        let left = op == "trimStart"
        let labels =
            left
            ? ["移动左边界", "Move Left Border", "Move Left Boundary", "Adjust Left Edge", "Move Left Edge"]
            : ["移动右边界", "Move Right Border", "Move Right Boundary", "Adjust Right Edge", "Move Right Edge"]
        let hits = r.e.children.filter { $0.role == "AXHandle" && matches($0.desc, labels) }
        guard hits.count == 1, let item = hits.first, item.canSet("AXPosition"), let rect = item.frame,
            let container = r.e.frame, let a = wholeBar(r.start), let b = wholeBar(r.end),
            abs(grid.x(a) - container.minX) <= 1.1, abs(grid.x(b) - container.maxX) <= 1.1,
            abs(left ? rect.minX - container.minX : rect.maxX - container.maxX) <= 1.1
        else {
            throw Problem(
                "edit_edge",
                "Require a writable region boundary and whole-bar landmarks. Loop and fade handles are never used.")
        }
        return item
    }
}
