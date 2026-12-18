import AppKit
import Foundation

func musicalPosition(_ text: String) -> Obj? {
    func component(_ pattern: String) -> Int? {
        guard let range = text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) else { return nil }
        return decimal(String(text[range])).map(Int.init)
    }
    guard let bar = component(#"-?\d+\s*(?:个\s*)?(?:小节|bars?\b)"#) else { return nil }
    return compact([
        "bar": bar, "beat": component(#"\d+\s*(?:个\s*)?(?:节拍|beats?\b)"#) ?? 1,
        "division": component(#"\d+\s*(?:个\s*)?(?:等份|分格|divisions?\b)"#),
        "tick": component(#"\d+\s*(?:个\s*)?(?:滴答|ticks?\b)"#),
    ])
}

struct Region {
    let track: Track, e: Element, index: Int, name: String, help: String, size: String
    var ref: String { "r_" + hashKey(track.ref, String(index), name, String(help.prefix(160)), size) }
    var selected: Bool { e.bool("AXSelected") == true }
    var start: Obj? {
        let x = help.range(of: #"结束于|ends? at|ending at"#, options: [.regularExpression, .caseInsensitive])
        return musicalPosition(x.map { String(help[..<$0.lowerBound]) } ?? help)
    }
    var end: Obj? {
        guard let r = help.range(of: #"结束于|ends? at|ending at"#, options: [.regularExpression, .caseInsensitive])
        else { return nil }
        return musicalPosition(String(help[r.upperBound...]))
    }
    var kind: String {
        if help.contains("MIDI") { return "midi" }
        if help.localizedCaseInsensitiveContains("audio") || help.contains("音频片段") { return "audio" }
        if help.contains("样式片段") || help.localizedCaseInsensitiveContains("pattern region") { return "pattern" }
        if help.contains("伴奏乐手") || help.localizedCaseInsensitiveContains("session player") { return "sessionPlayer" }
        return "unknown"
    }
    func item(_ detail: Bool = false) -> Obj {
        var d = compact([
            "region": ref, "name": name, "track": track.ref, "trackName": track.name, "index": index,
            "kind": kind, "selected": selected, "start": start, "end": end, "lengthText": size,
        ])
        if detail {
            d["element"] = e.toItem(track.w, full: true)
            d["handles"] = e.children.map { $0.toItem(track.w) }
        }
        return d
    }
}

extension Arrangement {
    func regions(_ only: String = "") throws -> [Region] {
        guard let content = content else {
            throw Problem("no_lanes", "Reveal Tracks content. Close Live Loops-only mode.")
        }
        let lanes = content.children.filter { $0.role == "AXLayoutArea" && !$0.desc.isEmpty }
        var regions = [Region]()
        let groups = Dictionary(grouping: lanes, by: { trackIdentity($0.desc) })
        for t in tracks where only.isEmpty || only == t.ref {
            guard let matches = groups[t.signature], matches.count == 1, let lane = matches.first else {
                throw Problem(
                    "unmatched_lane", "Cannot reliably pair one track header with its content lane.",
                    ["track": t.name])
            }
            let clips = lane.children.filter { $0.role == "AXLayoutItem" }
            for (i, c) in clips.enumerated() {
                guard regions.count < 5000 else {
                    throw Problem("region_limit", "Select a specific track to inspect at most 5,000 clips.")
                }
                let a = c.batch(["AXDescription", "AXHelp", "AXSizeDescription"])
                regions.append(
                    Region(
                        track: t, e: c, index: i + 1, name: a.str("AXDescription"), help: a.str("AXHelp"),
                        size: a.str("AXSizeDescription")))
            }
        }
        return regions
    }
}

extension Session {
    func regionCommand(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        let w = action == "list" ? try tracksWindow() : try allowProjectWrite(args, stopRequired: true)
        let arrange = try Arrangement(w)
        if !args.str("track").isEmpty { _ = try arrange.target(args) }
        let all = try arrange.regions(action == "list" ? args.str("track") : "")
        if action == "list" {
            let offset = max(0, args.int("offset"))
            let limit = max(1, min(args.flag("detail") ? 20 : 160, args.int("limit", 45)))
            let q = norm(args.str("query"))
            let found = all.filter {
                (q.isEmpty || norm($0.name).contains(q)) && (!args.flag("selectedOnly") || $0.selected)
            }
            let next = min(found.count, offset + limit)
            return observed(
                compact([
                    "effectiveLimit": limit, "more": next < found.count,
                    "nextOffset": next < found.count ? next : nil,
                    "project": w.projectRef, "matched": found.count, "offset": offset, "rendered": all.count,
                    "regions": found.dropFirst(offset).prefix(limit).map { $0.item(args.flag("detail")) },
                    "scope":
                        "AX track lanes. Times are parsed only when given by Logic. Inspect raw help for precision.",
                ]))
        }
        let wanted = args.str("region")
        guard let target = all.first(where: { $0.ref == wanted }),
            args.str("track").isEmpty || args.str("track") == target.track.ref
        else {
            throw Problem(
                "stale_region", "Refresh regions after any change to name, position, content or track order.")
        }
        let targetEl = w.element.at(target.e.route) ?? target.e
        guard targetEl.desc == target.name, trackIdentity(target.track.row.desc) == target.track.signature else {
            throw Problem("stale_region", "Region changed since inspection.")
        }
        if action == "move" {
            return try moveRegionToBar(args, arrangement: arrange, regions: all, target: target, element: targetEl)
        }
        if action == "options" || action == "choose" {
            if action == "choose" && (!args.flag("confirm") || args.strings("path").isEmpty) {
                throw Problem("confirmation_required", "Choose an exact contextual command with confirm=true.")
            }
            try selectRegion(target, el: targetEl, all: all)
            let m = try triggerPopup(targetEl, context: true)
            var cancel = true
            defer { if cancel { try? m.action("AXCancel") } }
            if action == "options" { return optionList(m, args) }
            let entry = try choose(m, path: args.strings("path"))
            cancel = false
            ms(165)
            refresh()
            let nearby = (try? Arrangement(w).regions(target.track.ref)) ?? []
            return sent(
                ["chosen": entry.path, "trackRegions": nearby.prefix(35).map { $0.item() }],
                "Contextual command sent. Check the intended property.")
        }
        if action == "select" {
            if args.flag("add") || args["enabled"] as? Bool == false {
                let value = args["enabled"] as? Bool ?? true
                if target.selected != value {
                    try targetEl.set(value, attr: "AXSelected")
                    ms(70)
                }
                if target.selected != value { return sent(target.item(), "Selection differs.") }
            } else {
                try selectRegion(target, el: targetEl, all: all)
            }
            return verified(target.item(), "Region selection read from the Tracks lane.")
        }
        if action == "rename" {
            let name = try args.require("name")
            guard let field = targetEl.children.first(where: { $0.role == "AXTextField" && $0.desc == target.name })
            else {
                throw Problem("name_hidden", "Zoom in to expose the region name.")
            }
            try selectRegion(target, el: targetEl, all: all)
            try rename(field, from: target.name, to: name)
            ms(120)
            if let changed = try Arrangement(w).regions(target.track.ref).first(where: {
                $0.index == target.index && $0.name == name
            }) {
                return verified(changed.item(), "Region name read back on the same track.")
            }
            return sent(["requested": name], "Rename unconfirmed.")
        }
        let path: [[String]]
        switch action {
        case "duplicate": path = [["编辑", "Edit"], ["重复", "Repeat"], ["一次", "Once"]]
        case "split": path = [["编辑", "Edit"], ["拆分", "Split"], ["播放头处的片段", "Regions at Playhead"]]
        case "moveToPlayhead": path = [["编辑", "Edit"], ["移动", "Move"], ["到播放头", "To Playhead"]]
        case "cycle": path = [["浏览", "Navigate"], ["按所选设定定位符并启用循环", "Set Locators by Selection and Enable Cycle"]]
        case "delete":
            guard args.flag("confirm") else {
                throw Problem("confirmation_required", "Deleting this region requires confirm=true.")
            }
            path = [["编辑", "Edit"], ["删除", "Delete"]]
        default: throw Problem("unknown_action", "Unsupported region action.")
        }
        let before = all.filter { $0.track.ref == target.track.ref }
        let position = try Toolbar(w).snapshot()
        try selectRegion(target, el: targetEl, all: all)
        let item = try menuNamed(path)
        try runMenu(item)
        ms(240)
        refresh()
        guard projectKey == args.str("project"), modalWindow == nil else {
            return sent(overview(), "Window or project changed, inspect before continuing.")
        }
        let after = try Arrangement(w).regions(target.track.ref)
        let changed = after.filter { r in !before.contains { $0.ref == r.ref } }
        let d: Obj = [
            "before": before.count, "after": after.count, "target": target.item(),
            "changed": changed.prefix(12).map { $0.item() },
            "selection": after.filter { $0.selected }.prefix(15).map { $0.item() },
        ]
        if action == "duplicate", after.count == before.count + 1,
            changed.contains(where: { $0.kind == target.kind && $0.size == target.size })
        {
            return verified(d, "One additional region of the same displayed length and type on this track.")
        }
        if action == "delete", after.count == before.count - 1, !after.contains(where: { $0.ref == wanted }) {
            return verified(d, "Target no longer present. Track region count decreased by one.")
        }
        let atHead = changed.contains {
            $0.start?.int("bar") == position.int("position.bar", -1)
                && $0.start?.int("beat") == position.int("position.beat", -1)
        }
        if action == "split", after.count == before.count + 1, atHead {
            return verified(
                d, "Region count increased by one and a region begins at the requested playhead bar/beat.")
        }
        if action == "moveToPlayhead", after.count == before.count, atHead,
            changed.contains(where: { $0.name == target.name })
        {
            return verified(d, "Moved region read back at playhead bar/beat.")
        }
        if action == "cycle" {
            var d = d
            d["transport"] = try Toolbar(w).snapshot()
            return sent(d, "Verify both locator values. Cycle enabled alone does not confirm its range.")
        }
        return sent(d, "Region edit requires a fresh inspection.")
    }
    func selectRegion(_ target: Region, el: Element, all: [Region]) throws {
        try checkAccess()
        let other = all.filter { $0.ref != target.ref && $0.selected }
        guard el.canSet("AXSelected"), other.allSatisfy({ $0.e.canSet("AXSelected") }) else {
            throw Problem("selection_locked", "Selection is not writable in this area.")
        }
        for r in other { try r.e.set(false, attr: "AXSelected") }
        if el.bool("AXSelected") != true { try el.set(true, attr: "AXSelected") }
        ms(70)
        let now = try Arrangement(target.track.w).regions()
        guard el.bool("AXSelected") == true, el.desc == target.name,
            now.filter({ $0.selected }).map(\.ref) == [target.ref]
        else {
            throw Problem("selection_unconfirmed", "Cannot establish a unique selected clip. No further edits sent.")
        }
    }
}
