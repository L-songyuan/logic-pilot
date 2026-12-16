import AudioToolbox
import Foundation

/// Protocol for opt-in Rack instruments only. No lookup by track position or tag.
enum RackControl {
    static func read(_ id: String, full: Bool = false) throws -> Obj {
        guard id.hasPrefix("rk-") else { throw Problem("rack_id", "Choose a Pilot Rack from list.") }
        let r = try LocalChannel.request(id, line: Data((full ? "READ" : "GET").utf8), timeoutMs: 800)
        guard r.str("instance") == id, r.int("pid") > 0, r.int("api") == 1, r.str("status") == "observed",
            r.str("digest").count == 64, !r.str("revision").isEmpty
        else {
            throw Problem("rack_id", "The instrument did not return a valid identity.")
        }
        return r
    }
    static func handle(_ a: Obj) throws -> Obj {
        let op = try a.require("action")
        if op == "list" {
            let names = (try? fm.contentsOfDirectory(atPath: LocalChannel.directory.path)) ?? []
            let rows = names.filter { $0.hasPrefix("rk-") && $0.hasSuffix(".sock") }.sorted().prefix(64)
                .compactMap { try? read(String($0.dropLast(5))) }
            var d = AudioComponentDescription(
                componentType: kAudioUnitType_MusicDevice, componentSubType: 0x506c_526b,
                componentManufacturer: 0x4c50_696c, componentFlags: 0, componentFlagsMask: 0)
            let registered = AudioComponentFindNext(nil, &d)
            var version: UInt32 = 0
            if let component = registered { AudioComponentGetVersion(component, &version) }
            let profile = CFPreferencesCopyAppValue("aumu-PlRk-LPil" as CFString, logicBundle as CFString) as? Obj
            let cached = profile?.int("componentVersion") == Int(version) && version > 0
            let issue = cached && profile?.int("ValidationResult") == 2 && profile?["ChannelConfigurations"] == nil
            return observed([
                "componentVersion": version, "logicProfileMatchesVersion": cached, "logicValidationIssue": issue,
                "profileGuidance": issue
                    ? "Logic reported an unavailable AU on this profile. Check Plug-in Manager and use the normal validation path. Do not override validation."
                    : "Confirm the intended instance and tag separately.",
                "registered": registered != nil, "instances": rows, "count": rows.count,
                "scope":
                    "Only Pilot Rack instruments, across local hosts. Verify the nonzero Bridge ID, instance and PID. A normal Vital insert is not addressable.",
            ])
        }
        let id = try a.require("instance")
        let before = try read(id, full: op == "read")
        if op == "read" {
            var base = before
            let values = base.removeValue(forKey: "settings") as? Obj ?? [:]
            let fields = values.keys.sorted().map {
                ["name": $0.replacingOccurrences(of: "_", with: " "), "field": $0, "raw": values[$0] as Any] as Obj
            }
            base["scope"] =
                "Last verified base patch in this Rack. Macro offsets are host percentages. MIDI, modulation and current audio are not inferred from settings. Transport is last observed (-1 unknown, 0 stopped, 1 playing, 2 recording)."
            return SynthCatalog.select(fields, a, collection: "settings", base: base)
        }
        let restore = op == "restore" || op == "previewRestore"
        let write = op == "apply" || op == "restore"
        let tag = a.int("expectedTag")
        let pid = a.int("expectedPID")
        let revision = try a.require("revision")
        guard ["apply", "preview", "restore", "previewRestore"].contains(op),
            (1...999).contains(tag), pid > 0, before.int("pid") == pid, before.int("tag") == tag,
            before.str("revision") == revision, before.flag("ready"),
            revision.utf8.allSatisfy({
                ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 70) || ($0 >= 97 && $0 <= 102) || $0 == 45
            })
        else {
            throw Problem(
                "rack_changed", "Stop the host, release notes, and recheck this Rack, nonzero ID, PID and revision.")
        }
        var patch: Data?
        var goal = before.str("previous")
        var display = Obj()
        if !restore {
            guard let recipe = a["recipe"] as? Obj else {
                throw Problem("rack_recipe", "Render an original Vital design first.")
            }
            let design = try VitalDesign(recipe)
            let phrase = try VitalScore(recipe, style: design.style)
            let host = try VitalHost()
            let token = try VitalWorkbench.snapshot(design, score: phrase, catalog: host.catalog)
            guard host.version == before.str("version"), token == a.str("snapshot") else {
                throw Problem("rack_snapshot", "Version or recipe differs from the rendered snapshot.")
            }
            let program = try design.make(host.state())
            try host.loadGenerated(program)
            _ = try host.apply(design.changes)
            let current = try host.state()
            try VitalWorkbench.verifyStructure(program, current)
            guard let s = current["settings"] as? Obj, s.number("sample_on") == 0 else {
                throw Problem("rack_sampler", "Use a synthesized patch with the sample generator disabled.")
            }
            let bytes = try VitalWorkbench.json(current)
            guard bytes.count <= 1024 * 1024 else {
                throw Problem("rack_size", "The generated patch exceeds the Rack limit.")
            }
            patch = bytes
            goal = VitalWorkbench.sha(bytes)
            display = ["targetName": design.name, "snapshot": token, "patchBytes": bytes.count]
        }
        guard goal.utf8.count == 64, goal.utf8.allSatisfy({ ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }),
            goal != before.str("digest")
        else { throw Problem("rack_no_change", "No different patch available for this operation.") }
        let plan =
            "rack_"
            + hashKey(
                id, String(pid), String(tag), revision, before.str("digest"), goal,
                restore ? "restore" : a.str("snapshot"))
        display.merge([
            "plan": plan, "before": before, "targetDigest": goal,
            "scope":
                "Switch one loaded Rack base patch. Host macro offsets are retained. No MIDI, playback, file loading or project save.",
        ]) { _, v in v }
        if !write { return observed(display) }
        guard a.flag("confirm"), a.str("plan") == plan else {
            throw Problem("rack_plan", "Preview this exact revision again.")
        }
        let prefix = "\(id) \(tag) \(revision) \(goal)"
        if let bytes = patch {
            // Staging has no audible effect. Only the final frame can select a new patch.
            for offset in stride(from: 0, to: bytes.count, by: 6000) {
                let end = min(offset + 6000, bytes.count)
                let chunk = bytes[offset..<end].base64EncodedString()
                let r = try LocalChannel.request(id, line: Data("DATA \(prefix) \(offset) \(chunk)".utf8))
                guard r.int("received") == end else {
                    throw Problem("rack_upload", "Staging interrupted. No switch sent.")
                }
            }
        }
        guard try read(id).str("revision") == revision else {
            throw Problem("rack_changed", "Target changed during staging.")
        }
        try ControlMode.checkCooperation()
        let reply = try LocalChannel.request(
            id, line: Data(((restore ? "RESTORE " : "COMMIT ") + prefix).utf8), timeoutMs: 5000, write: true)
        if reply.str("status") == "refused" { return reply }
        ms(45)
        let after = try read(id)
        display["after"] = after
        guard after.int("pid") == pid, after.int("tag") == tag, after.str("digest") == goal,
            after.str("previous") == before.str("digest"), after.str("revision") == reply.str("revision"),
            after.str("revision") != revision,
            (after["macroOffsets"] as? [Double]) == (before["macroOffsets"] as? [Double])
        else { return sent(display, "Patch switch sent. Recheck the host instead of retrying.") }
        return verified(
            display,
            "The standby Vital accepted the preset. The active Rack returned the expected base patch and a new revision. Audio rendering and DAW persistence are separate."
        )
    }
}
