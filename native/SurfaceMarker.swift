import Foundation

extension MCUState {
    static let markerKeys: [String: UInt8] = ["previousMarker": 0x5b, "nextMarker": 0x5c, "createMarker": 0x55]
    /// Temporary Marker mode: hold MARKER only for the second key.
    /// Restoring the two key-up states is handled by SurfaceMIDI.perform.
    func markerKeys(_ a: Obj) throws -> [[UInt8]] {
        guard let target = Self.markerKeys[a.str("action")], (1...9999).contains(a.int("bar")),
            (1...64).contains(a.int("beat")),
            lamp(0x54) == "off", lamp(0x55) == "off"
        else {
            throw Problem(
                "marker_guard", "Require the current bar and beat and both Marker and Nudge mode lamps off.")
        }
        return [[0x90, 0x54, 127]] + Self.press(target) + [[0x90, 0x54, 0]]
    }
}

extension SurfaceMIDI {
    func marker(_ a: Obj, client: Int32) throws -> Obj {
        let action = try a.require("action")
        let s = try Session()
        let initial = snapshot
        let keys = try initial.validatedFrames(a)
        func read(_ match: Bool) throws -> (Obj, [String]) {
            s.refresh()
            let w = try s.allowProjectWrite(a, stopRequired: true)
            let bar = try Toolbar(w)
            let t = bar.snapshot()
            guard !s.app.isActive, !s.app.isHidden, s.soleSurfaceProject(w), bar.toggle("record") == false,
                let x = t.number("position.bar"), let y = t.number("position.beat"),
                !match || (x == a.number("bar") && y == a.number("beat"))
            else {
                throw Problem(
                    "marker_position", "A stopped, single, inactive project with the expected playhead is required.")
            }
            let ruler = try Arrangement(w).ruler
            let names =
                ruler?.children.filter {
                    $0.role == "AXLayoutItem"
                        && ($0.desc.localizedCaseInsensitiveContains("marker") || $0.desc.contains("标记"))
                }.map { $0.desc + " " + $0.string("AXHelp") } ?? []
            return (t, names.sorted())
        }
        let first = try read(true)
        let last = try read(true)
        guard first.1 == last.1, snapshot.session == initial.session,
            first.0.str("position") == last.0.str("position")
        else {
            throw Problem("marker_changed", "Playhead or marker view changed. Refresh the controller.")
        }
        try SurfaceService.checkAlive(a, client)
        try perform(a, expected: keys)
        var info: Obj = [
            "action": action, "project": a.str("project"), "before": first.0, "messages": keys.count,
            "retryWithoutInspection": false,
        ]
        let ok = waitFor(1.3, step: 96) { () -> Bool? in
            guard let (next, markers) = try? read(false), self.snapshot.session == initial.session else { return nil }
            info["after"] = next
            let delta = (next.int("position.bar") - a.int("bar")) * 128 + next.int("position.beat") - a.int("beat")
            switch action {
            case "nextMarker": return delta > 0 ? true : nil
            case "previousMarker": return delta < 0 ? true : nil
            default:
                info["visibleMarkers"] = markers.count
                return markers.count == first.1.count + 1 && Set(first.1).isSubset(of: Set(markers)) ? true : nil
            }
        }
        if ok == true {
            return verified(
                info,
                action == "createMarker"
                    ? "One additional marker was exposed by the ruler."
                    : "The visible playhead moved in the requested direction. The marker name was not verified.")
        }
        return sent(
            info,
            "One temporary Marker chord was sent. No reliable marker or playhead change was exposed. Do not repeat blindly."
        )
    }
}
