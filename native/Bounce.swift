import AppKit
import Foundation

struct BouncePanel {
    let w: Window
    let start: Element, end: Element, ok: Element
    let options: [String: Element]
    let formats: [Element]
    init(_ window: Window) throws {
        guard window.modal, window.element.identifier != "save-panel",
            ["并轨", "bounce"].contains(where: { norm(window.title).hasPrefix($0) })
        else { throw Problem("not_bounce", "Open File → Bounce → Project or Section in Logic.") }
        let roots = window.element.children
        func adjacent(_ labels: [String]) -> Element? {
            guard
                let i = roots.firstIndex(where: { e in
                    e.role == "AXStaticText"
                        && matches(
                            e.string("AXValue").replacingOccurrences(of: "：", with: "").replacingOccurrences(
                                of: ":", with: ""), labels)
                }), roots.indices.contains(i + 1), roots[i + 1].role == "AXGroup", roots[i + 1].children.count == 4
            else { return nil }
            return roots[i + 1]
        }
        guard let a = adjacent(["开始", "Start"]), let b = adjacent(["结束", "End"]),
            let accept = roots.first(where: {
                $0.role == "AXButton" && matches($0.title, ["好", "OK", "确定", "Bounce", "并轨"])
            })
        else {
            throw Problem("bounce_layout", "Cannot confirm the bounce range fields and primary button.")
        }
        self.w = window
        start = a
        end = b
        ok = accept
        let all = window.element.all(7, limit: 300) { ["AXPopUpButton", "AXCheckBox"].contains($0.role) }
        let ids = [
            "type": "_NS:773", "bits": "_NS:812", "rate": "_NS:837", "format": "_NS:894", "dither": "_NS:746",
            "mode": "_NS:295", "normalize": "_NS:710",
            "tail": "_NS:30", "tempo": "_NS:44", "secondPass": "_NS:277", "addProject": "_NS:731",
            "addMusic": "_NS:739", "surround": "_NS:911",
        ]
        var values = [String: Element]()
        for (name, id) in ids {
            let found = all.filter { $0.identifier == id }
            if found.count == 1 { values[name] = found.first }
        }
        options = values
        formats = all.filter { $0.identifier == "enable" && $0.role == "AXCheckBox" }
    }
    func components(_ group: Element) -> [Int] { group.children.compactMap { Int($0.vd) } }
    func data() -> Obj {
        var d: Obj = [
            "window": w.key, "title": w.title, "start": components(start), "end": components(end),
            "targets": formats.map { compact(["name": $0.desc, "enabled": $0.number.map { $0 != 0 }]) },
        ]
        for (name, el) in options { d[name] = el.role == "AXCheckBox" ? el.number.map { $0 != 0 } : el.value }
        return d
    }
    func requirePCM() throws {
        let chosen = formats.filter { $0.number == 1 }
        guard formats.count >= 3, formats.allSatisfy({ $0.number != nil }), chosen.count == 1,
            matches(chosen[0].desc, ["未压缩", "Uncompressed", "PCM"]),
            ["type", "bits", "rate", "format", "mode", "normalize", "tail", "addMusic", "addProject", "surround"]
                .allSatisfy({ options[$0] != nil })
        else {
            throw Problem(
                "bounce_targets",
                "Choose only PCM / Uncompressed and display its settings. Use logic_inspect for other formats.",
                data())
        }
        guard ["addMusic", "addProject", "surround", "secondPass"].allSatisfy({ options[$0]?.number == 0 }),
            matches(options["format"]?.string("AXValue") ?? "", ["间插", "Interleaved"])
        else {
            throw Problem(
                "bounce_outputs", "Use interleaved PCM without library additions, surround, or second pass.", data())
        }
    }
    func setBoundary(_ group: Element, _ value: Int, verify: () throws -> Void) throws {
        let goal = [value, 1, 1, 1]
        let elements = group.children
        guard elements.count == 4, components(group).count == 4 else {
            throw Problem("range_unknown", "Bounce field is not bar-based.")
        }
        let deadline = ProcessInfo.processInfo.systemUptime + 5
        for (i, c) in elements.enumerated() {
            guard var current = Int(c.vd) else { throw Problem("no_time", "Time field is not readable.") }
            var steps = 0
            while current != goal[i] && steps < 4000 && ProcessInfo.processInfo.systemUptime < deadline {
                if steps % 5 == 0 { try verify() }
                guard let raw = c.number else { throw Problem("no_time", "Cannot read time field.") }
                let delta = current < goal[i] ? 65536.0 : -65536.0
                try c.set(raw + delta)
                steps += 1
                guard let x = Int(c.vd), abs(x - goal[i]) < abs(current - goal[i]) else { break }
                current = x
            }
        }
        guard components(group) == goal else {
            throw Problem(
                "range_differs", "Cannot set this boundary. Check project length and meter.",
                ["observed": components(group), "wanted": goal])
        }
    }
}

extension Session {
    func bounce(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        if action == "inspect" {
            let panel = try BouncePanel(window(args.str("window")))
            return observed(panel.data())
        }
        let project = try checkProject(args)
        try checkAccess()
        var destination: URL?
        if action == "render" {
            guard args.flag("confirm") else {
                throw Problem("confirmation_required", "Rendering requires confirm=true and a new file name.")
            }
            destination = try outputURL(args.require("path"))
            guard ["aif", "aiff", "wav", "caf"].contains(destination?.pathExtension.lowercased() ?? "") else {
                throw Problem("bad_output", "Choose .wav, .aif, .aiff or .caf.")
            }
        }
        guard let start = args["start"] as? Int, let end = args["end"] as? Int, start >= 1, end > start, end <= 9999
        else {
            throw Problem(
                "explicit_range",
                "Specify both start and exclusive end bar. Logic may use a stale selection by default.")
        }
        if modalWindow == nil {
            _ = try self.project(["action": "bounce", "project": project.projectRef])
            _ = waitFor(3.0, step: 95) {
                self.refresh()
                return self.front.flatMap { try? BouncePanel($0) }
            }
            ms(210)
            refresh()
        }
        guard let w = front, projectKey == args.str("project") else {
            throw Problem("bounce_missing", "Check the bounce panel and current project.")
        }
        if !args.str("window").isEmpty && w.key != args.str("window") && args.str("window") != project.key {
            throw Problem("stale_window", "Inspect the current Bounce panel.")
        }
        try assertWindow(w, allowDialog: true)
        let panel = try BouncePanel(w)
        try panel.requirePCM()
        let prior = panel.data()
        func verify() throws {
            try assertWindow(w, allowDialog: true)
            guard w.title == w.element.title, project.projectRef == args.str("project") else {
                throw Problem("bounce_changed", "The project or bounce window changed.")
            }
        }
        let chinese = w.title.contains("并轨")
        var choices = [(String, String)]()
        if let to = destination {
            let type: String
            switch to.pathExtension.lowercased() {
            case "aif", "aiff": type = "AIFF"
            case "wav": type = "WAVE"
            default: type = "CAF"
            }
            choices.append(("type", type))
        } else if !args.str("type").isEmpty {
            choices.append(("type", args.str("type")))
        }
        if !args.str("bits").isEmpty {
            let bits = args.str("bits")
            choices.append(
                ("bits", bits == "32" ? (chinese ? "32 位浮点" : "32 Bit Float") : bits + (chinese ? " 位" : " Bit")))
        }
        if !args.str("sampleRate").isEmpty { choices.append(("rate", args.str("sampleRate") + " kHz")) }
        if !args.str("normalize").isEmpty {
            let options =
                chinese
                ? ["on": "开", "off": "关", "protection": "仅过载保护"]
                : ["on": "On", "off": "Off", "protection": "Overload Protection Only"]
            guard let value = options[args.str("normalize")] else {
                throw Problem("normalization", "Choose on, off or protection.")
            }
            choices.append(("normalize", value))
        }
        if args.flag("offline") { choices.append(("mode", chinese ? "离线" : "Offline")) }
        for (key, target) in choices {
            try verify()
            guard let el = panel.options[key], el.role == "AXPopUpButton" else {
                throw Problem("option_missing", "No \(key) field.")
            }
            if norm(el.string("AXValue")) == norm(target) { continue }
            let menu = try triggerPopup(el, context: false)
            do { _ = try choose(menu, path: [target]) } catch {
                try? menu.action("AXCancel")
                throw error
            }
            ms(140)
            guard norm(el.string("AXValue")) == norm(target) else {
                throw Problem(
                    "option_unconfirmed", "Bounce option differs.",
                    ["option": key, "wanted": target, "observed": el.string("AXValue")])
            }
        }
        if let tail = args["tail"] as? Bool, let tick = panel.options["tail"], tick.number != (tail ? 1 : 0) {
            try tick.action()
            ms(100)
            guard tick.number == (tail ? 1 : 0) else { throw Problem("tail", "Unconfirmed audio tail setting.") }
        }
        if end <= (panel.components(panel.start).first ?? 1) {
            try panel.setBoundary(panel.start, start, verify: verify)
            try panel.setBoundary(panel.end, end, verify: verify)
        } else {
            try panel.setBoundary(panel.end, end, verify: verify)
            try panel.setBoundary(panel.start, start, verify: verify)
        }
        let current = try BouncePanel(w)
        try current.requirePCM()
        guard current.components(current.start) == [start, 1, 1, 1],
            current.components(current.end) == [end, 1, 1, 1],
            choices.allSatisfy({ norm(current.options[$0.0]?.string("AXValue") ?? "") == norm($0.1) })
        else {
            throw Problem("bounce_mismatch", "Settings changed during setup. No render was started.", current.data())
        }
        var d: Obj = ["before": prior, "settings": current.data()]
        if action == "prepare" { return verified(d, "Bounce panel read back. Rendering has not started.") }
        guard let to = destination else { throw Problem("destination", "Missing render path.") }
        guard !matches(current.options["mode"]?.string("AXValue") ?? "", ["实时", "Realtime", "Real-time"]) else {
            throw Problem(
                "realtime_mode", "Use offline=true or choose a non-realtime mode to avoid unexpected playback.")
        }
        try verify()
        try current.ok.action()
        guard
            let fileWindow = waitFor(
                3.5, step: 110,
                { () -> Window? in
                    self.refresh()
                    guard let fw = self.front, fw.element.identifier == "save-panel" else { return nil }
                    return fw
                })
        else { return sent(d, "No standard save panel yet. Check Logic before resubmitting.") }
        ms(210)
        refresh()
        let stable = try window()
        guard stable.element.identifier == "save-panel", stable.title == fileWindow.title else {
            throw Problem("save_mismatch", "No matching bounce save panel.")
        }
        let r = try files([
            "action": "save", "window": stable.key, "path": to.path, "confirm": true, "project": args.str("project"),
        ])
        let path = r.str("path").isEmpty ? to.path : r.str("path")
        d["path"] = path
        let audio = waitFor(12, step: 280) { () -> Obj? in
            guard fm.fileExists(atPath: path) else { return nil }
            self.refresh()
            guard self.responsive, self.modalWindow == nil,
                let x = try? analyzeAudio(["path": path, "action": "info"]), x.int("frames") > 0
            else { return nil }
            ms(240)
            guard let y = try? analyzeAudio(["path": path, "action": "info"]),
                x.int("fileBytes") == y.int("fileBytes"), x.int("frames") == y.int("frames")
            else { return nil }
            return y
        }
        if let audio = audio {
            d["audio"] = audio
            return verified(
                d,
                "Requested bar range and settings read back. A fresh stable audio file decodes with nonzero frame count. Analyze or preview separately."
            )
        }
        d["after"] = overview()
        return sent(
            d,
            "Render not yet confirmed. Wait for completion and use logic_audio on the destination, without re-issuing bounce."
        )
    }
}
