import AppKit
import Foundation

/// Derive a bar grid from live, labeled region boundaries. Reject sparse,
/// conflicting, or too-coarsely zoomed views. No pointer movement or app focus.
struct BarGrid {
    let scale: Double
    let firstX: Double
    let count: Int
    let error: Double
    init(points: [(bar: Int, x: Double)]) throws {
        let points = points.filter { $0.bar > 0 && $0.x.isFinite }
        let groups = Dictionary(grouping: points, by: \.bar)
        guard groups.count >= 3 else {
            throw Problem(
                "grid_sparse",
                "Need at least three distinct, readable whole-bar region boundaries. No pointer fallback.")
        }
        let series = groups.map {
            (bar: Double($0.key), x: $0.value.reduce(0.0) { $0 + $1.x } / Double($0.value.count))
        }.sorted { $0.bar < $1.bar }
        let n = Double(series.count)
        let xMean = series.reduce(0.0) { $0 + $1.x } / n
        let bMean = series.reduce(0.0) { $0 + $1.bar } / n
        let covariance = series.reduce(0.0) { $0 + ($1.bar - bMean) * ($1.x - xMean) }
        let variance = series.reduce(0.0) { $0 + ($1.bar - bMean) * ($1.bar - bMean) }
        let slope = covariance / variance
        guard slope.isFinite, slope >= 12, slope <= 20000 else {
            throw Problem("grid_coarse", "Zoom in or use a custom bars and beats LCD.")
        }
        let first = xMean - (bMean - 1) * slope
        let residual = points.map { abs(first + (Double($0.bar) - 1) * slope - $0.x) }.max() ?? .infinity
        guard residual <= 1.1 else {
            throw Problem(
                "grid_inconsistent",
                "Bar landmarks do not agree. Check meter changes, scroll position or clip truncation.",
                ["maxError": residual])
        }
        scale = slope
        firstX = first
        count = series.count
        error = residual
    }
    init(regions: [Region]) throws {
        var points = [(bar: Int, x: Double)]()
        for r in regions {
            guard let a = wholeBar(r.start), let b = wholeBar(r.end), b > a, let frame = r.e.frame, frame.width >= 8
            else { continue }
            points.append((a, frame.minX))
            points.append((b, frame.maxX))
        }
        try self.init(points: points)
    }
    var summary: Obj {
        [
            "pointsPerBar": scale, "distinctBars": count, "largestResidual": error,
            "source": "Geometry of whole-bar AX regions. Bar estimates, not sub-tick measurements.",
        ]
    }
    func x(_ bar: Int) -> Double { firstX + Double(bar - 1) * scale }
    func bar(_ x: Double) -> Int? {
        let nearest = ((x - firstX) / scale).rounded() + 1
        guard nearest.isFinite, nearest >= 1, nearest <= 99999, abs(self.x(Int(nearest)) - x) <= 1.1 else {
            return nil
        }
        return Int(nearest)
    }
}
func wholeBar(_ value: Obj?) -> Int? {
    guard let v = value, v.int("bar") > 0, v.int("beat", 1) == 1, v.int("division", 1) == 1, v.int("tick", 1) == 1
    else { return nil }
    return v.int("bar")
}
func setTimelinePoint(_ el: Element, _ x: Double, kind: String) throws {
    guard ["AXLayoutItem", "AXHandle"].contains(el.role), el.canSet("AXPosition"),
        let f = el.frame, x.isFinite, abs(x) < 1_000_000
    else { throw Problem("not_positionable", "The intended object does not expose an editable timeline position.") }
    if abs(f.minX - x) < 0.35 { return }
    var p = CGPoint(x: x.rounded(), y: f.minY)
    guard let v = AXValueCreate(.cgPoint, &p) else {
        throw Problem("bad_geometry", "No usable timeline coordinates.")
    }
    try ControlMode.checkCooperation()
    Dispatch.mark("AXPosition " + kind)
    let rc = AXUIElementSetAttributeValue(el.ax, "AXPosition" as CFString, v)
    guard rc == .success else {
        throw Problem("timeline_set", "Logic rejected the position.", ["axResult": rc.rawValue])
    }
    ms(95)
}

extension Session {
    func moveRegionToBar(_ args: Obj, arrangement: Arrangement, regions: [Region], target: Region, element: Element)
        throws -> Obj
    {
        let w = arrangement.w
        let grid = try BarGrid(regions: regions)
        let bar = args.int("bar")
        guard (1...9999).contains(bar), let start = wholeBar(target.start), let end = wholeBar(target.end),
            end > start,
            let lane = element.ref("AXParent"), trackIdentity(lane.desc) == target.track.signature,
            let ruler = arrangement.ruler, let bounds = ruler.frame, let mouseFree = element.frame,
            abs(grid.x(start) - mouseFree.minX) <= 1.1
        else {
            throw Problem("bar_move_requirements", "Choose a whole-bar region with trustworthy timeline geometry.")
        }
        let destinationEnd = bar + end - start
        guard grid.x(bar) >= bounds.minX, grid.x(destinationEnd) <= bounds.maxX else {
            throw Problem(
                "target_outside_view", "Choose a destination inside the visible ruler. No automatic scrolling.")
        }
        for other in regions where other.track.ref == target.track.ref && other.ref != target.ref {
            guard let a = wholeBar(other.start), let b = wholeBar(other.end), bar >= b || destinationEnd <= a else {
                throw Problem(
                    "possible_overlap", "A different clip may overlap the destination. No move dispatched.",
                    ["other": other.name])
            }
        }
        guard !regions.contains(where: { $0.selected && $0.ref != target.ref }) else {
            throw Problem("selection_conflict", "Select the target region alone before moving it.")
        }
        guard target.selected else {
            throw Problem("selection_required", "Select this region first, then use its current reference.")
        }
        let point = grid.x(bar)
        _ = try allowProjectWrite(args, stopRequired: true)
        guard trackIdentity(lane.desc) == target.track.signature, element.desc == target.name,
            element.frame == mouseFree,
            w.projectRef == args.str("project")
        else { throw Problem("region_moved", "Timeline changed during preflight.") }
        try setTimelinePoint(element, point, kind: "region")
        let after = try Arrangement(w).regions()
        let hits = after.filter({
            $0.name == target.name && $0.track.ref == target.track.ref && wholeBar($0.start) == bar
                && wholeBar($0.end) == destinationEnd
        })
        let othersBefore = regions.filter { $0.ref != target.ref }.map(\.ref)
        let delta = compact([
            "from": start, "requested": bar, "after": hits.first?.item(), "grid": grid.summary,
            "otherRefsUnchanged": after.filter { $0.ref != hits.first?.ref }.map(\.ref) == othersBefore,
        ])
        if hits.count == 1, regions.count == after.count {
            return verified(
                delta, "Same track, name and length. Start and end read from Logic's musical position text.")
        }
        return sent(delta, "Inspect the timeline. No automatic second drag or retry.")
    }
    func rulerRange(_ args: Obj, w: Window, write: Bool) throws -> Obj {
        let arrangement = try Arrangement(w)
        let grid = try BarGrid(regions: arrangement.regions())
        guard let ruler = arrangement.ruler, let frame = ruler.frame else {
            throw Problem("ruler_hidden", "No Tracks ruler exposed.")
        }
        let start = args.int("start")
        let end = args.int("end")
        if write && (start < 1 || end <= start || grid.x(start) < frame.minX || grid.x(end) > frame.maxX) {
            throw Problem("range_outside", "Choose whole bars inside the current Tracks ruler.")
        }
        func controls() throws -> (cycle: Element, left: Element, right: Element) {
            guard
                let cycle = ruler.children.first(where: {
                    $0.role == "AXLayoutItem" && matches($0.desc, ["循环片段", "Cycle Area", "Cycle Region", "Cycle"])
                }),
                let l = cycle.children.first(where: {
                    $0.role == "AXHandle" && matches($0.desc, ["左定位符", "Left Locator"])
                }),
                let r = cycle.children.first(where: {
                    $0.role == "AXHandle" && matches($0.desc, ["右定位符", "Right Locator"])
                })
            else {
                throw Problem(
                    "handles_hidden", "Enable cycle to expose both ruler handles, or show custom locator fields.")
            }
            return (cycle, l, r)
        }
        func readBars() throws -> [Int] {
            let c = try controls()
            guard let x = c.left.frame?.minX, let y = c.right.frame?.minX, let a = grid.bar(x), let b = grid.bar(y),
                b > a,
                let length = musicalPosition(c.cycle.string("AXSizeDescription")), length.int("bar") == b - a,
                length["tick"] == nil, length["division"] == nil,
                !norm(c.cycle.string("AXSizeDescription")).contains("节拍"),
                !norm(c.cycle.string("AXSizeDescription")).contains("beat")
            else {
                throw Problem(
                    "ambiguous_locators",
                    "Locator geometry and the cycle's own length do not establish whole-bar bounds.")
            }
            return [a, b]
        }
        let toolbar = try Toolbar(w)
        guard let original = toolbar.toggle("cycle") else { throw Problem("cycle_hidden", "Show the cycle switch.") }
        if !original && write {
            guard try toolbar.setToggle("cycle", true).str("status") == "verified" else {
                throw Problem("cycle_enable", "Could not expose cycle handles.")
            }
            ms(90)
        }
        var result: Obj
        do {
            let before = try readBars()
            if write {
                let order = end <= before[0] ? [(0, start), (1, end)] : [(1, end), (0, start)]
                for (index, bar) in order {
                    try checkAccess()
                    guard frame == ruler.frame, w.projectRef == args.str("project") else {
                        throw Problem("grid_changed", "Ruler or project changed.")
                    }
                    let c = try controls()
                    try setTimelinePoint(
                        index == 0 ? c.left : c.right, grid.x(bar),
                        kind: index == 0 ? "left locator" : "right locator")
                    let positions = try readBars()
                    guard positions[index] == bar else {
                        throw Problem(
                            "locator_unreached", "Handle did not reach required bar.", ["actual": positions])
                    }
                }
            }
            let after = try readBars()
            let info: Obj = [
                "beforeBars": before, "leftBar": after[0], "rightBar": after[1], "grid": grid.summary,
                "precision": "whole-bar estimate from handle geometry and independently reported duration",
                "length": try controls().cycle.string("AXSizeDescription"),
            ]
            if write {
                result =
                    after == [start, end]
                    ? verified(info, "Both handle positions and the displayed cycle length agree at bar resolution.")
                    : sent(info, "Locator readback differs.")
            } else {
                result = observed(info)
            }
        } catch {
            if !original && write, try toolbar.setToggle("cycle", false).str("status") != "verified" {
                throw Problem("cycle_restore", "Check the cycle switch and locator state.")
            }
            throw error
        }
        let enabled = (args["enabled"] as? Bool) ?? original
        if write, try toolbar.setToggle("cycle", enabled).str("status") != "verified" {
            throw Problem("cycle_restore", "Check the final cycle switch.")
        }
        result["cycle"] = toolbar.toggle("cycle")
        return result
    }
}
