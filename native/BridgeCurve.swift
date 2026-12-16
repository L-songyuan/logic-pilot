import Foundation

enum BridgeCurve {
    static func validate(_ points: [Obj], field: Int) throws {
        guard (0...2).contains(field), points.isEmpty || (2...48).contains(points.count) else {
            throw Problem("curve_count", "Use two to 48 points, or an empty array to clear the lane.")
        }
        var last = -1.0
        for point in points {
            guard let beat = point.number("beat"), let value = point.number("value"), beat.isFinite, value.isFinite,
                beat > last,
                (0...1_000_000).contains(beat), PilotUnits.audioRanges[field].contains(value)
            else {
                throw Problem(
                    "curve_bounds", "Use strictly increasing nonnegative beats and valid values for this parameter.")
            }
            last = beat
        }
    }
    static func handle(_ a: Obj) throws -> Obj {
        let id = try a.require("instance")
        let action = try a.require("action")
        let parameter = try a.require("parameter")
        guard id.hasPrefix("au-"), let field = PilotUnits.audioFields.firstIndex(of: parameter), field < 3 else {
            throw Problem("curve_instance", "Use a Pilot Bridge instance and trim, balance or width.")
        }
        let unit = try PilotUnits.read(id)
        guard unit.int("curveAPI") == 1, let params = unit["parameters"] as? Obj, let base = params.number(parameter),
            let tag = params.number("tag")
        else {
            throw Problem("curve_version", "A current Pilot Bridge instance with automation support is required.")
        }
        func query(_ command: String, _ write: Bool = false) throws -> Obj {
            let reply = try LocalChannel.request(id, line: Data(command.utf8), timeoutMs: 700, write: write)
            if reply.str("status") == "refused" {
                throw Problem("curve_changed", "Instance, tag, recording or lane changed before commit.")
            }
            guard reply.str("status") == "observed", reply.str("parameter") == parameter, reply.str("instance") == id,
                let list = reply["points"] as? [Obj], reply.int("revision", -1) >= 0
            else { throw Problem("curve_response", "Invalid lane response.") }
            try validate(list, field: field)
            return reply
        }
        let before = try query("CURVE \(id) \(field)")
        let revision = before.int("revision")
        var info: Obj = [
            "instance": id, "parameter": parameter, "revision": revision, "base": base, "expectedTag": tag,
            "points": before["points"] ?? [],
            "activeOnLastBlock": unit.flag("freshRender") && (unit.int("curveMask") & (1 << field)) != 0,
            "scope":
                "One in-memory Pilot Bridge lane. Host quarter-note beats, evaluated each audio block only while playing with explicit non-recording state. A changed base value or Bridge ID suspends it. Not Logic project automation.",
        ]
        if action == "read" {
            info["armedBase"] = before["base"]
            info["armedTag"] = before["tag"]
            return observed(info)
        }
        guard ["preview", "apply"].contains(action), let points = a["points"] as? [Obj],
            a.number("expectedTag") == tag, a.int("revision", -1) == revision, let expected = a.number("expected"),
            abs(expected - base) < 0.00001
        else {
            throw Problem(
                "curve_stale", "Read the lane again. Use the current expectedTag, revision and expected base value.")
        }
        try validate(points, field: field)
        let render = unit["render"] as? Obj
        if !points.isEmpty && render?.int("recording") == 1 {
            throw Problem("recording", "Do not arm a curve during recording.")
        }
        if field != 0 && !points.isEmpty && render?.int("channels") == 1 {
            throw Problem("mono", "Pan and width need a stereo bus.")
        }
        let content = try JSONSerialization.data(
            withJSONObject: [parameter, points, base, tag, revision] as [Any], options: .sortedKeys)
        let plan = "curve_" + hashKey(id, content.base64EncodedString())
        info["plan"] = plan
        info["previous"] = info["points"]
        info["points"] = points
        if action == "preview" { return observed(info) }
        guard a.flag("confirm"), a.str("plan") == plan else {
            throw Problem("curve_plan", "Preview the exact lane before applying it.")
        }
        var wire = "DRAW \(id) \(field) \(Int(tag)) \(revision) \(base) \(points.count)"
        for p in points { wire += " \(p.number("beat")!) \(p.number("value")!)" }
        try ControlMode.checkCooperation()
        let applied = try query(wire, true)
        let reread = try query("CURVE \(id) \(field)")
        guard revision + 1 == applied.int("revision"), reread.int("revision") == revision + 1,
            let actual = reread["points"] as? [Obj], actual.count == points.count,
            zip(actual, points).allSatisfy({
                sameScalar($0["beat"], $1["beat"]) && sameScalar($0["value"], $1["value"])
            })
        else {
            throw Problem("curve_unconfirmed", "The lane did not read back. Inspect it before any further action.")
        }
        info["revision"] = revision + 1
        info["points"] = actual
        info["activeOnLastBlock"] = nil
        info["armed"] = !points.isEmpty
        return verified(
            info,
            points.isEmpty
                ? "The temporary lane was removed."
                : "The temporary lane read back. Playback was not started and no region or automation point was written into Logic."
        )
    }
}
