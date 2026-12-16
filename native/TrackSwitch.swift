import Foundation

/// Recording-related switches are never toggled blindly. Any linked changes
/// in the exposed bank are reported and prevent a verified result.
enum BackgroundSwitch {
    static let names: Set<String> = ["protect", "freeze", "power", "arm", "monitor"]
    static func validate(_ a: Obj) throws -> String {
        let key = a.str("action")
        guard names.contains(key), a.flag("confirm"), a["expectedEnabled"] is Bool,
            let enabled = a["enabled"] as? Bool, !a.str("expectedName").isEmpty, !a.str("track").isEmpty,
            !a.str("project").isEmpty
        else {
            throw Problem(
                "switch_intent", "Provide the current track, exact name, expectedEnabled, enabled and confirm.")
        }
        if enabled && ["arm", "monitor"].contains(key) && !(a.flag("allowInput") && a.flag("allowSound")) {
            throw Problem(
                "switch_input",
                "Explicit input and sound permission are required for enabling record readiness or monitoring.")
        }
        return key
    }
}
extension Session {
    func backgroundSwitch(_ a: Obj) throws -> Obj {
        let key = try BackgroundSwitch.validate(a)
        func read() throws -> (Element, [String], [Bool?], Track) {
            refresh()
            let w = try allowProjectWrite(a, stopRequired: true)
            guard soleSurfaceProject(w), !w.temporaryProject, !app.isActive, !app.isHidden,
                try Toolbar(w).toggle("record") == false
            else {
                throw Problem("switch_project", "One named, inactive, stopped project is required.")
            }
            let map = try Arrangement(w)
            let target = try map.target(a)
            guard map.tracks.count <= 200, let element = target.controls[key],
                element.enabled, element.actions.contains("AXPress"),
                ["AXCheckBox", "AXButton"].contains(element.role)
            else {
                throw Problem("switch_hidden", "Expose this specific switch. No menu or focus fallback.")
            }
            if ["arm", "monitor"].contains(key) && a.flag("enabled") {
                guard target.selected, map.tracks.filter(\.selected).count == 1,
                    !map.tracks.contains(where: {
                        $0.ref != target.ref
                            && ($0.controls["arm"]?.number == 1 || $0.controls["monitor"]?.number == 1)
                    })
                else {
                    throw Problem(
                        "switch_route", "Use one selected track and check other record-enabled or monitored tracks.")
                }
            }
            let values = map.tracks.map { t -> Bool? in
                guard let n = t.controls[key]?.number, n == 0 || n == 1 else { return nil }
                return n == 1
            }
            return (element, map.tracks.map(\.ref), values, target)
        }
        let (el, refs, old, t) = try read()
        let n = t.index - 1
        let desired = a.flag("enabled")
        guard let before = old[n], before == a.flag("expectedEnabled") else {
            throw Problem("switch_changed", "Observed switch does not match the expected value.")
        }
        var details: Obj = [
            "track": t.ref, "name": t.name, "field": key, "before": before, "requested": desired,
            "retryWithoutInspection": false, "changed": false,
        ]
        if before == desired { return verified(details, "The switch already matches. No action sent.") }
        let (final, last, state, _) = try read()
        guard el.same(final), refs == last, state == old else {
            throw Problem("switch_changed", "Refresh track state and selection first.")
        }
        try final.action()
        details["changed"] = nil
        var stable = 0
        for _ in 0..<8 {
            ms(95)
            guard let (_, current, v, _) = try? read(), current == refs else { break }
            let related = refs.indices.filter { $0 != n && v[$0] != old[$0] }.map { refs[$0] }
            details["after"] = v[n]
            details["otherSwitchChanges"] = related
            if !related.isEmpty { break }
            stable = v[n] == desired ? stable + 1 : 0
            if stable >= 2 {
                details["changed"] = true
                return verified(
                    details,
                    "The same switch matched twice. No other exposed switch of that kind changed. Recording was not started."
                )
            }
        }
        return sent(details, "Refresh the track controls and routing before any further action.")
    }
}
