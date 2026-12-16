import AppKit
import AudioToolbox
import Foundation

enum PilotUnits {
    static let audioFields = ["trim", "balance", "width", "tag"]
    static let audioRanges: [ClosedRange<Double>] = [-60...6, -100...100, 0...200, 0...999]
    static func enrich(_ reply: Obj) -> Obj {
        var data = reply
        let age = reply.number("ageMs")
        let active = !reply.flag("bypass") && (age.map { $0 >= 0 && $0 < 1500 } ?? false)
        data["freshRender"] = active
        if reply.str("instance").hasPrefix("mf-") {
            data["scope"] =
                "One Pilot MIDI instance. Event counters are local to this load. Parameters transform incoming events only. No playback, raw MIDI export or region editing."
            return data
        }
        data["scope"] =
            "One Pilot Bridge instance. Render values are last observed; transport is available only if the host supplied callbacks. Meter reads contain no PCM. A separate authorized sample action is required for audio."
        if var render = reply["render"] as? Obj {
            for name in ["inPeakL", "inPeakR", "outPeakL", "outPeakR", "rmsL", "rmsR", "peakHold"] {
                if let linear = render.number(name) { render[name + "DbFS"] = roundedDB(linear) }
            }
            data["render"] = render
        }
        return data
    }
    static func read(_ instance: String) throws -> Obj {
        let reply = try LocalChannel.request(instance, line: Data("GET".utf8), timeoutMs: 450)
        guard reply.int("api") == 2, reply.str("instance") == instance, reply.str("status") == "observed",
            reply["parameters"] is Obj
        else {
            throw Problem("au_changed", "The requested audio unit has been unloaded or its identity changed.")
        }
        return enrich(reply)
    }
    // AUHostingService is launched by launchd, not with Logic as its PPID.
    // Only consider the one Logic instance or an Apple AU service explicitly
    // attributed to that host by macOS. An arbitrary DAW may load the same AU.
    static func logicOwner(_ pid: pid_t) -> pid_t? {
        let apps = Session.running
        guard apps.count == 1, let logic = apps.first, pid > 0 else { return nil }
        if pid == logic.processIdentifier { return pid }
        guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
            let bundle = app.bundleIdentifier, bundle.hasPrefix("com.apple.audio.AUHostingService"),
            app.executableURL?.path.hasPrefix(
                "/System/Library/Frameworks/AudioToolbox.framework/XPCServices/AUHostingService") == true,
            let name = logic.localizedName, !name.isEmpty, app.localizedName == "AUHostingService (\(name))"
        else { return nil }
        return logic.processIdentifier
    }
    static func instances(midi: Bool) -> [Obj] {
        let paths = (try? fm.contentsOfDirectory(atPath: LocalChannel.directory.path)) ?? []
        return paths.filter { $0.hasPrefix(midi ? "mf-" : "au-") && $0.hasSuffix(".sock") }.sorted().prefix(128)
            .compactMap {
                name -> Obj? in
                let id = String(name.dropLast(5))
                guard let d = try? read(id) else { return nil }
                return compact([
                    "instance": id, "progressUI": d["progressUI"], "activityUI": d["activityUI"],
                    "requestsUI": d["requestsUI"],
                    "curveAPI": d["curveAPI"],
                    "sampleAPI": d["sampleAPI"], "sampling": d["sampling"],
                    "curveMask": d["curveMask"], "progressRevision": d["progressRevision"],
                    "editorReadRevision": d["editorReadRevision"], "outputConnected": d["outputConnected"],
                    "pid": d["pid"], "logicHostPID": logicOwner(pid_t(clamping: d.int("pid"))),
                    "parameters": d["parameters"], "bypass": d["bypass"],
                    "freshRender": d["freshRender"], "ageMs": d["ageMs"], "sequence": d["sequence"],
                ])
            }
    }
    static func display(_ args: Obj) throws -> Obj {
        let id = try args.require("instance")
        guard args.str("action") == "update", id.hasPrefix("au-"), let data = args["display"] as? Obj,
            let job = UUID(uuidString: data.str("id"))?.uuidString.lowercased(),
            (0...999).contains(args.int("expectedTag", -1))
        else {
            throw Problem("display_request", "Provide the current job and exact Pilot Bridge instance.")
        }
        let previous = try read(id)
        if !args.str("project").isEmpty && !data.flag("finished") {
            let host = try Session()
            let window = try host.checkProject(args)
            guard host.soleSurfaceProject(window), host.pid == logicOwner(pid_t(clamping: previous.int("pid"))),
                previous.int("pid") == args.int("expectedPID"), host.modalWindow == nil
            else {
                throw Problem("display_host", "Logic document or display host changed; no update sent.")
            }
        }
        let tag = args.int("expectedTag")
        guard previous.flag("progressUI") else {
            throw Problem(
                "editor_version",
                "This instance predates the native progress display. Use the updated Pilot Bridge when you next load the project."
            )
        }
        guard (previous["parameters"] as? Obj)?.int("tag") == tag else {
            throw Problem("au_tag_changed", "Bridge ID changed. Re-bind the intended instance.")
        }
        let encoded = try JSONSerialization.data(
            withJSONObject: data, options: [.sortedKeys, .withoutEscapingSlashes]
        ).base64EncodedString()
        guard encoded.count <= 8188 else { throw Problem("progress_size", "Shorten the task label.") }
        let wire = "PROGRESS \(id) \(tag) \(job) \(data.flag("finished") ? 1:0) \(encoded)"
        let reply = try LocalChannel.request(id, line: Data(wire.utf8), timeoutMs: 750, write: true)
        guard reply.str("status") == "verified" else { return reply }
        guard reply.str("instance") == id, reply.int("revision") > previous.int("progressRevision") else {
            throw Problem("progress_unverified", "Bridge did not acknowledge a newer progress frame.")
        }
        return verified(reply, "The selected AU received the task display. No parameter changed.")
    }
    static func registered(midi: Bool) -> Bool {
        var desc = AudioComponentDescription(
            componentType: midi ? kAudioUnitType_MIDIProcessor : kAudioUnitType_Effect,
            componentSubType: midi ? 0x506c_6d32 : 0x506c_6232, componentManufacturer: 0x4c50_696c,
            componentFlags: 0, componentFlagsMask: 0)
        return AudioComponentFindNext(nil, &desc) != nil
    }
    /// Read a short sequence of already-rendered block summaries. This never
    /// asks a host to pull audio or start a transport, and returns no PCM.
    static func meter(_ id: String, _ before: Obj, _ durationMs: Int) throws -> Obj {
        let start = ProcessInfo.processInfo.systemUptime
        let end = start + Double(durationMs) / 1000
        let initial = before.int("sequence")
        var sequence = initial
        var observedPeaks = [String: Double]()
        var frames = 0
        var blocks = 0
        var playing = 0
        var energy = [String: Double]()
        var counts = [String: Int]()
        var correlation: Double?
        var last = before
        var sample: Obj?
        while ProcessInfo.processInfo.systemUptime < end {
            ms(min(50, max(1, Int((end - ProcessInfo.processInfo.systemUptime) * 1000))))
            last = try read(id)
            guard last.int("pid") == before.int("pid") else {
                throw Problem("au_reloaded", "Instance changed during metering.")
            }
            guard last.flag("freshRender"), last.int("sequence") > sequence,
                let block = last["render"] as? Obj, block.int("blockFrames") > 0
            else { continue }
            sequence = last.int("sequence")
            let size = block.int("blockFrames")
            frames += size
            blocks += 1
            if block.int("playing") == 1 { playing += 1 }
            for k in ["inPeakL", "inPeakR", "outPeakL", "outPeakR"] {
                if let level = block.number(k), level >= 0 { observedPeaks[k] = max(observedPeaks[k] ?? 0, level) }
            }
            for k in ["rmsL", "rmsR"] {
                if let rms = block.number(k), rms >= 0 {
                    energy[k, default: 0] += rms * rms * Double(size)
                    counts[k, default: 0] += size
                }
            }
            if let value = block.number("correlation") { correlation = min(correlation ?? 1, value) }
            sample = block
        }
        var linear = observedPeaks
        for (k, value) in energy {
            if let count = counts[k], count > 0 { linear[k] = sqrt(value / Double(count)) }
        }
        var db = Obj()
        for (k, v) in linear { db[k] = roundedDB(v) }
        return observed(
            compact([
                "instance": id, "advanced": blocks > 0, "sampledBlocks": blocks, "sampledFrames": frames,
                "elapsedMs": Int((ProcessInfo.processInfo.systemUptime - start) * 1000),
                "firstSequence": initial, "lastSequence": sequence, "sampledWhilePlaying": playing,
                "linear": linear, "dBFS": db, "minimumBlockCorrelation": correlation,
                "bypass": last["bypass"], "lastBlock": sample,
                "scope": blocks > 0
                    ? "Sparse snapshots of new audio blocks only. Peak and RMS exclude unsampled blocks. No playback, raw audio or continuous loudness measurement."
                    : "No new rendered block observed. Silence cannot be inferred. Playback was not started.",
            ]))
    }
    static func handle(_ a: Obj, midi: Bool) throws -> Obj {
        let fields = midi ? ["transpose", "velocity", "tag"] : audioFields
        let ranges: [ClosedRange<Double>] = midi ? [-24...24, 1...200, 0...999] : audioRanges
        let action = try a.require("action")
        if action == "list" {
            let list = instances(midi: midi)
            return observed([
                "registered": registered(midi: midi), "instances": list, "count": list.count,
                "scope": midi
                    ? "Pilot MIDI processors in local audio hosts. Confirm instance and Bridge ID on the target MIDI FX strip. No event data or source MIDI clips are read."
                    : "Already loaded Pilot Bridge effects only. Existing progressUI editors can mirror the task. No insert is needed for collaboration. Render data may be stale while bypassed or suspended."
                    ,
            ])
        }
        let id = try a.require("instance")
        guard id.hasPrefix(midi ? "mf-" : "au-") else {
            throw Problem("invalid_instance", "Choose an instance of this effect from its list.")
        }
        let before = try read(id)
        if action == "read" { return before }
        if !midi && action == "meter" { return try meter(id, before, max(100, min(a.int("durationMs", 1000), 8000))) }
        if action == "wait" {
            let start = a.int("afterSequence", before.int("sequence"))
            let end =
                ProcessInfo.processInfo.systemUptime + Double(max(1, min(a.int("timeoutMs", 1200), 8000))) / 1000
            var last = before.int("sequence")
            repeat {
                let next = try read(id)
                last = next.int("sequence", last)
                if next.int("sequence") > start && next.flag("freshRender") {
                    var result = next
                    result["advanced"] = true
                    return result
                }
                ms(45)
            } while ProcessInfo.processInfo.systemUptime < end
            return observed([
                "advanced": false, "afterSequence": start, "lastSequence": last, "instance": id,
                "message": "No later render observed. Playback was not started.",
            ])
        }
        guard action == "set", a.flag("confirm"), let field = fields.firstIndex(of: a.str("parameter")),
            let value = a.number("value"), let expected = a.number("expected"), value.isFinite, expected.isFinite,
            ranges[field].contains(value), (!midi && field != 3) || value.rounded() == value,
            !midi
                || (ranges[field].contains(expected) && expected.rounded() == expected
                    && a.number("expectedTag") != nil)
        else {
            throw Problem(
                "au_parameter",
                "Provide instance, expected, confirm and a parameter value in range. MIDI FX requires integer parameters and expectedTag."
            )
        }
        guard let params = before["parameters"] as? Obj, let current = params.number(fields[field]),
            abs(current - expected) <= 0.00001
        else { throw Problem("changed", "Parameter changed. Read the same instance again.") }
        if let tag = a.number("expectedTag"), tag != params.number("tag") {
            throw Problem("au_tag_changed", "Bridge ID changed. Refresh the list.")
        }
        if let rendered = before["render"] as? Obj, rendered.int("recording") == 1,
            (before.number("ageMs") ?? .infinity) < 1500
        {
            throw Problem("recording", "No background parameter edits during active recording.")
        }
        if abs(current - value) <= 0.00001 {
            return verified(
                ["instance": id, "parameter": fields[field], "actual": current, "before": current, "changed": false],
                "Parameter already has the requested value.")
        }
        // One command, one exact socket. Do not route by mutable track name or a tag alone.
        let cmd =
            midi
            ? "SET \(id) \(field) \(Int(expected)) \(Int(value)) \(a.int("expectedTag"))"
            : "SET \(id) \(field) \(expected) \(value)"
        let reply = try LocalChannel.request(id, line: Data(cmd.utf8), write: true)
        if ["refused", "uncertain"].contains(reply.str("status")) { return reply }
        guard reply.str("instance") == id, reply.int("pid") == before.int("pid") else {
            throw Problem("au_reloaded", "Instance changed during the write.")
        }
        ms(55)
        let after = try read(id)
        let finalParams = after["parameters"] as? Obj
        guard before.int("pid") == after.int("pid"),
            fields[field] == "tag" || finalParams?.number("tag") == params.number("tag")
        else {
            throw Problem(
                "au_reloaded", "Instance identity or tag changed during readback. Check the host before retrying.")
        }
        let actual = finalParams?.number(fields[field])
        let applied =
            (midi
            ? ["appliedTranspose", "appliedVelocity", "appliedTag"]
            : ["appliedTrim", "appliedBalance", "appliedWidth", "appliedTag"])[field]
        let render = after["render"] as? Obj
        let rendered =
            after.flag("freshRender") && after.int("sequence") > before.int("sequence")
            && abs((render?.number(applied) ?? .infinity) - value) < 0.00002
            && (midi ? after.flag("outputConnected") : render?.int("smoothingFrames") == 0)
        let summary = compact([
            "instance": id, "parameter": fields[field], "before": current, "requested": value, "actual": actual,
            "changed": actual.map { abs($0 - current) > 0.00001 },
            "newRenderObserved": rendered, "parameters": after["parameters"],
        ])
        if abs((actual ?? .infinity) - value) < 0.00002 {
            return verified(
                summary,
                rendered
                    ? "Parameter and a new completed render agree."
                    : "Parameter read back. The host has not confirmed a fresh, settled render. Project persistence is not implied."
            )
        }
        return sent(summary, "Value changed or automation overrode the request.")
    }
}
