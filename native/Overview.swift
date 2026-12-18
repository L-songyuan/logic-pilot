import AppKit
import Foundation

extension Session {
    // Read only the existing embedded roll. Never open it or infer notes
    // from pixel positions. Explicitly distinguish hidden, empty and partial.
    private func visibleRoll(_ w: Window, limit: Int) throws -> Obj {
        let names = ["Piano Roll", "钢琴卷帘", "鋼琴捲軸", "钢琴卷帘编辑器"]
        let roots = w.element.children.filter { $0.role == "AXGroup" && matches($0.desc, names) }
        let areas = roots.flatMap { node in
            node.all(
                13, limit: 900,
                descend: {
                    !["AXLayoutItem", "AXLayoutArea", "AXTable", "AXOutline", "AXButton", "AXSlider"].contains(
                        $0.role)
                        && !matches($0.desc, ["钢琴卷帘键盘", "Piano Roll Keyboard"])
                },
                { $0.role == "AXLayoutArea" && matches($0.desc, names) })
        }
        guard areas.count == 1, let roll = areas.first else {
            return ["visible": false, "reason": areas.isEmpty ? "not_exposed" : "ambiguous"]
        }
        let items = roll.children
        let columns = [
            "AXRole", "AXDescription", "AXTitle", "AXValueDescription", "AXHelp", "AXSizeDescription", "AXSelected",
        ]
        func read(_ el: Element, _ index: Int) -> Obj {
            let a = el.batch(columns)
            var row = compact([
                "row": index + 1, "role": a["AXRole"], "label": a["AXDescription"],
                "title": a["AXTitle"], "display": a["AXValueDescription"], "detail": a["AXHelp"],
                "length": a["AXSizeDescription"], "selected": a["AXSelected"],
            ])
            if let pos = musicalPosition(a.str("AXDescription")) ?? musicalPosition(a.str("AXHelp")) {
                row["position"] = pos
            }
            return row
        }
        let page = items.prefix(limit).enumerated().map { read($0.element, $0.offset) }
        let after = roll.children
        guard
            items.count == after.count
                && page.enumerated().allSatisfy({ i, e in
                    NSDictionary(dictionary: e).isEqual(to: read(after[i], i))
                })
        else { throw Problem("roll_changed", "Piano Roll changed during readback. Refresh.") }
        return [
            "visible": true, "total": items.count, "omitted": items.count - page.count, "items": page,
            "scope":
                "Exposed AX items only. Row offsets are not event IDs. Use Event List or saved MIDI for exact values.",
        ]
    }
    func snapshot(_ args: Obj) throws -> Obj {
        let w = try tracksWindow()
        let initial = w.projectRef
        if args["project"] != nil { _ = try checkProject(args) }
        let toolbar = try Toolbar(w)
        let n = max(1, min(5000, args.int("limit", 30)))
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
        if args.flag("piano") {
            data["piano"] = try visibleRoll(current, limit: min(512, n))
            refresh()
            guard projectKey == initial else { throw Problem("roll_changed", "Project changed.") }
        }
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
