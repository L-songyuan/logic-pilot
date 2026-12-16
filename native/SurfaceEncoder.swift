import Foundation

extension MCUState {
    /// Rotate only. Never press a V-Pot or switch layers: doing so may open,
    /// replace or reset a plug-in. Recheck both display rows on the MIDI queue.
    func rotation(_ a: Obj) throws -> [[UInt8]] {
        let index = a.int("strip") - 1
        let delta = a.int("steps")
        let name = a.str("expectedLabel")
        guard (0..<8).contains(index), (-4...4).contains(delta), delta != 0, hasLCD,
            a.str("bank") == bank, !name.isEmpty, label(index) == name,
            (0..<8).filter({ label($0) == name }).count == 1, lamp(0x32) == "off",
            !a.str("expectedDisplay").isEmpty, label(index, bottom: true) == a.str("expectedDisplay"),
            a.number("expectedValue") != nil, !a.str("track").isEmpty
        else {
            throw Problem(
                "encoder_guard",
                "Read the current bank, parameter label and lower row. Flip, blank and ambiguous labels are blocked.")
        }
        switch a.str("action") {
        case "panStep":
            guard display(10...11).uppercased() == "PN", lamp(0x2a) == "on" else {
                throw Problem("encoder_mode", "A verified Pan layer is required.")
            }
        case "instrumentStep":
            guard display(10...11).uppercased() == "IN", lamp(0x2d) == "on",
                !a.str("ref").isEmpty, !a.str("window").isEmpty, !a.str("plugin").isEmpty, !a.str("stripName").isEmpty
            else {
                throw Problem(
                    "encoder_mode", "An already selected instrument edit page and exact editor are required.")
            }
        default: throw Problem("encoder_action", "Unsupported encoder operation.")
        }
        return [[0xb0, UInt8(0x10 + index), UInt8((delta < 0 ? 0x40 : 0) + abs(delta))]]
    }
}

extension SurfaceMIDI {
    func step(_ a: Obj, client: Int32) throws -> Obj {
        let prior = snapshot
        let frames = try prior.validatedFrames(a)
        let pan = a.str("action") == "panStep"
        let session = try Session()
        func inspect() throws -> (Double, String) {
            session.refresh()
            let w = try session.allowProjectWrite(a, stopRequired: true, main: pan)
            guard session.soleSurfaceProject(w), try Toolbar(w).toggle("record") == false else {
                throw Problem("encoder_project", "Need one stopped, unambiguous project.")
            }
            let map = try Arrangement(w)
            let track = try map.target(a)
            let target = pan ? a.str("expectedLabel") : a.str("stripName")
            guard !target.isEmpty, track.name == target, map.tracks.filter({ $0.name == target }).count == 1 else {
                throw Problem("strip_identity", "The intended channel identity is not unique.")
            }
            if pan {
                guard let p = track.controls["pan"], let n = p.number, (-64...63).contains(n - 64) else {
                    throw Problem("encoder_pan", "Read a visible pan slider first.")
                }
                return (n - 64, p.vd)
            }
            guard track.selected, map.tracks.filter({ $0.selected }).count == 1 else {
                throw Problem("instrument_selection", "Select only the intended instrument track.")
            }
            let (window, el) = try session.resolve(a.require("ref"))
            var matches = 0
            let search = window.element.scan(depth: 24, limit: 5000) { control in
                if control.role == "AXSlider", control.label == el.label { matches += 1 }
                return true
            }
            guard window.key == a.str("window"), window.pluginName == a.str("plugin"), window.title == track.name,
                session.winList.filter({ $0.title == track.name && $0.pluginName == window.pluginName }).count == 1,
                el.role == "AXSlider", el.label == a.str("expectedLabel"), let raw = el.number,
                !search.cut, matches == 1
            else {
                throw Problem(
                    "instrument_identity", "Require one uniquely labeled slider in the selected instrument editor.")
            }
            try session.assertWindow(window)
            return (raw, el.vd)
        }
        let (raw, shown) = try inspect()
        guard sameScalar(raw, a["expectedValue"]) else {
            throw Problem("encoder_value", "The current value differs from the expected starting position.")
        }
        if pan {
            guard decimal(a["expectedDisplay"]) == raw else {
                throw Problem("encoder_pan", "Pan readbacks disagree.")
            }
        } else {
            let display = a.str("expectedDisplay")
            let exact = norm(shown) == norm(display)
            let left = DisplayValue(shown)
            let right = DisplayValue(display)
            guard !shown.isEmpty,
                exact || (left != nil && right != nil && left?.unit == right?.unit && left?.value == right?.value)
            else {
                throw Problem(
                    "instrument_value", "The editor and controller display disagree. No approximate inference.")
            }
        }
        try SurfaceService.checkAlive(a, client)
        try perform(a, expected: frames)
        var details: Obj = [
            "action": a.str("action"), "name": a.str("expectedLabel"), "before": raw, "displayBefore": shown,
            "steps": a.int("steps"), "retryWithoutInspection": false,
        ]
        let change = waitFor(1.2, step: 95) { () -> Obj? in
            let after = self.snapshot
            guard after.session == prior.session, after.bank == prior.bank,
                after.label(a.int("strip") - 1, bottom: true) != a.str("expectedDisplay"),
                let (current, text) = try? inspect(), !sameScalar(raw, current),
                (current - raw) * Double(a.int("steps")) > 0
            else { return nil }
            return [
                "after": current, "displayAfter": text,
                "hardwareDisplay": after.label(a.int("strip") - 1, bottom: true),
            ]
        }
        if let change {
            details.merge(change, uniquingKeysWith: { _, v in v })
            return verified(details, "LCD changed and the same slider moved in the requested direction.")
        }
        return sent(details, "One relative MIDI message was sent. Inspect the new value before any further rotation.")
    }
}
