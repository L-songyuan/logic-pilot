import AppKit
import Foundation

extension Session {
    func snapshot(_ args: Obj) throws -> Obj {
        let w = try tracksWindow()
        let initial = w.projectRef
        if args["project"] != nil { _ = try checkProject(args) }
        let toolbar = try Toolbar(w)
        let n = max(1, min(512, args.int("limit", 30)))
        let a = try Arrangement(w)
        let start = toolbar.snapshot()
        var data = overview()
        data["transport"] = start
        data["tracks"] = a.tracks.prefix(n).map { $0.summary() }
        data["renderedTracks"] = a.tracks.count
        data["omittedTrackCount"] = max(0, a.tracks.count - n)
        var gaps = [String]()
        if args["regions"] as? Bool != false {
            if let regions = try? a.regions() {
                data["renderedRegions"] = regions.count
                data["regions"] = regions.prefix(n).map { $0.item() }
                data["omittedRegionCount"] = max(0, regions.count - n)
                data["selectedRegions"] = regions.filter { $0.selected }.prefix(n).map(\.ref)
            } else {
                gaps.append("Track lanes could not be paired reliably, or exceeded the inspection budget.")
            }
        }
        if args["mixer"] as? Bool != false, let mixer = try? Mixer(w) {
            data["renderedStrips"] = mixer.strips.count
            data["mixer"] = mixer.strips.prefix(min(n, 20)).map { s -> Obj in
                let current = s.summary(detail: false)
                let slots = (current["slots"] as? [Obj] ?? []).filter {
                    $0.flag("occupied") || ["output", "automation"].contains($0.str("kind"))
                }
                return ["strip": s.ref, "name": s.name, "activeSlots": slots]
            }
        }
        refresh()
        guard projectKey == initial, let current = arrange, let rows = try? Arrangement(current),
            a.tracks.map(\.ref) == rows.tracks.map(\.ref)
        else {
            throw Problem("snapshot_changed", "Project or track order changed during inspection. Read again.")
        }
        data["warnings"] = gaps
        data["scope"] =
            "Read-only pass over currently exposed objects. It neither opens panes nor expands hidden tracks. This is not an atomic audio-engine snapshot."
        return observed(data)
    }
    func alerts(_ args: Obj) throws -> Obj {
        let w = try window(args.str("window"))
        let root = w.sheets.last ?? w.element
        guard w.modal || !w.sheets.isEmpty || w.element.identifier == "newProjectDialog" else {
            throw Problem("no_dialog", "Use logic_inspect to explore non-dialog windows.")
        }
        let allowed = [
            "AXButton", "AXCheckBox", "AXStaticText", "AXTextField", "AXPopUpButton", "AXRadioButton", "AXMenuButton",
            "AXComboBox", "AXSlider", "AXDisclosureTriangle",
        ]
        let budget = w.element.identifier.hasSuffix("-panel") ? 5 : 12
        let controls = root.all(
            budget, limit: 1100, descend: { !["AXOutline", "AXBrowser", "AXTable", "AXList"].contains($0.role) },
            { allowed.contains($0.role) })
        let items = controls.prefix(90).map { $0.toItem(w, full: args.flag("detail")) }
        return observed(
            compact([
                "project": projectKey, "window": w.key, "title": w.title, "id": w.element.identifier,
                "sheet": w.sheets.last?.identifier, "controls": items,
            ]))
    }
}
