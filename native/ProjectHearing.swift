import AppKit
import CryptoKit
import Darwin
import Foundation

/// Validate the currently running project independently of file rendering or AU
/// instance IDs. A different process, changed session, extra device or disrupted
/// clock invalidates the entire excerpt.
@available(macOS 14.2, *)
enum ProjectHearing {
    struct Scene {
        let project: String
        let file: String
        let route: LogicAudioRoute
        let layout: String
        let signature: String
        let context: Obj
        let time: Obj
        let playing: Bool
        let rulerTick: Int?
        init(_ s: Session, _ a: Obj) throws {
            s.refresh()
            try s.checkAccess()
            let w = try s.checkProject(a)
            guard !ControlMode.interactive, !w.temporaryProject, s.soleSurfaceProject(w), s.modalWindow == nil,
                !s.app.isHidden, let path = w.file, path.pathExtension.lowercased() == "logicx"
            else {
                throw Problem("hear_project", "Use one named project with accessible controls and no dialog.")
            }
            let toolbar = try Toolbar(w)
            let clock = toolbar.snapshot()
            guard let play = toolbar.toggle("play"), toolbar.toggle("record") == false,
                toolbar.toggle("cycle") == false,
                toolbar.toggle("metronome") == false, clock.int("position.bar") >= 1, clock.int("position.beat") >= 1
            else {
                throw Problem("hear_transport", "Require readable bars, no recording, no metronome and no cycle.")
            }
            let view = try Arrangement(w)
            guard (1...256).contains(view.tracks.count) else {
                throw Problem("hear_layout", "Expose the project track list.")
            }
            let headers = view.tracks.map { $0.summary() }
            guard headers.allSatisfy({ !$0.flag("arm") && !$0.flag("monitor") }) else {
                throw Problem("hear_input", "A visible track is armed or input-monitored. No excerpt requested.")
            }
            let solos = headers.filter { $0.flag("solo") }.map { $0.str("name") }
            let target = a.str("soloTrack")
            if !target.isEmpty {
                let matches = headers.filter {
                    $0.str("track") == target && $0.flag("solo") && $0.str("name") == a.str("expectedName")
                }
                guard matches.count == 1, solos.count == 1,
                    headers.filter({ $0.str("name") == a.str("expectedName") }).count == 1
                else {
                    throw Problem(
                        "hear_solo",
                        "Use one uniquely named, already soloed track. Recheck target and routing before capture.")
                }
            }
            let identity: [Obj] = headers.map { row in
                var c = row
                for k in ["volume", "volumeDb", "pan", "panDisplay", "automation", "automationParameter"] {
                    c.removeValue(forKey: k)
                }
                if !solos.isEmpty && !row.flag("solo") { c.removeValue(forKey: "mute") }
                return c
            }
            let regions = try view.regions()
            let key = EditLayout(view.tracks, regions: regions, meter: EditLayout.beats(clock.str("meter"))).key
            let ruler = try? MusicalClock(w)
            rulerTick = ruler?.tick
            var info: Obj = [
                "documentPath": path.resolvingSymlinksInPath().path, "layout": key, "tracks": headers.count,
                "regions": regions.count, "solo": solos,
                "soloTrack": target, "diskSHA256": try SurfaceProjectFile.digest(path),
                "positionPrecision": ruler != nil ? "tick" : (clock["position.tick"] == nil ? "beat" : "tick"),
                "dirty": w.element.ref("AXCloseButton")?.bool("AXEdited") ?? true,
                "selectedRegions": regions.filter { $0.selected }.map(\.ref),
            ]
            let r = try LogicAudioRoute(s)
            if let identity = r.routeInstance { info["routeInstance"] = identity }
            let fingerprint = try VitalWorkbench.json(
                [
                    "process": s.processStamp, "window": w.key,
                    "project": w.projectRef, "path": path.path, "audioProcess": r.object, "device": r.device,
                    "context": info.filter { $0.key != "dirty" },
                    "tracks": identity,
                ] as Obj)
            context = info
            layout = key
            signature = studioDigest(fingerprint)
            route = r
            project = w.projectRef
            file = path.lastPathComponent
            time = ProjectHearing.position(clock)
            playing = play
        }
        func plan(_ a: Obj) -> String {
            "hear_"
                + hashKey(
                    signature, String(a.int("durationMs")), String(a.int("bar")), String(a.int("beat", 1)),
                    String(a.int("absoluteTick", -1)), String(context.flag("dirty")),
                    String(!playing ? (rulerTick ?? -1) : -1), String(a.flag("reviewDirty")), String(playing),
                    playing ? "running" : ProjectHearing.key(time))
        }
        var publicState: Obj {
            [
                "project": project, "document": file, "pid": route.pid, "audioProcess": route.object,
                "outputDevice": route.device, "originalTick": rulerTick ?? -1,
                "source": "logic_process_output", "playing": playing, "position": time, "context": context,
                "scene": signature,
                "scope":
                    "One Logic process, stereo mix of its output. Includes everything routed to that output, such as solo, sends and audition sounds. No plug-in proxy, other process, microphone or offline file.",
            ]
        }
    }
    static let keys = ["bar", "beat", "division", "tick"]
    static func position(_ clock: Obj) -> Obj {
        var r = Obj()
        for k in keys { if let value = clock["position." + k] { r[k] = value } }
        return r
    }
    static func key(_ pos: Obj) -> String { keys.map { String(pos.int($0, -1)) }.joined(separator: "/") }
    static func transport(_ s: Session, _ a: Obj, play: Bool) throws -> Obj {
        s.refresh()
        try s.verifyPID()
        let w = try s.checkProject(a)
        guard s.soleSurfaceProject(w), s.modalWindow == nil, !s.app.isHidden else {
            throw Problem("hear_changed", "Project availability changed.")
        }
        let b = try Toolbar(w)
        guard b.toggle("record") == false, b.toggle("play") == play, b.toggle("cycle") == false,
            b.toggle("metronome") == false
        else {
            throw Problem("hear_changed", "Playback or recording state changed. Audio discarded.")
        }
        return position(b.snapshot())
    }
    static func run(_ a: Obj) throws -> Obj {
        let op = try a.require("action")
        let session = try Session()
        let scene = try Scene(session, a)
        let pass = op == "audition"
        let duration = a.int("durationMs")
        if op == "status" {
            var d = scene.publicState
            if a["absoluteTick"] != nil && scene.rulerTick == nil {
                throw Problem("hear_tick", "Cannot verify an absolute start or restore at tick precision.")
            }
            d["plan"] = scene.plan(a)
            d["permissionChecked"] = false
            d["auditionReady"] = !scene.playing && session.inputIssue == nil && a.int("bar") > 0
            d["listenReady"] = scene.playing && a["bar"] == nil
            d["statusOnly"] = true
            return observed(d)
        }
        guard ["prepare", "audition", "listen"].contains(op), a.flag("confirm"), a.flag("allowCapture"),
            a.flag("allowSystemPrompt"),
            a.int("expectedPID") == Int(scene.route.pid), scene.plan(a) == a.str("plan"),
            (400...60000).contains(duration),
            duration <= 12000 || (op != "prepare" && a.flag("retain"))
        else {
            throw Problem(
                "hear_consent",
                "Request system audio access and this exact Logic output only with consent and a fresh status plan.")
        }
        if op != "prepare" {
            guard a.flag("includeAudio"),
                pass
                    ? (a.flag("allowSound") && !scene.playing && session.inputIssue == nil
                        && (1...9999).contains(a.int("bar"))) : (scene.playing && a["bar"] == nil)
            else {
                throw Problem(
                    "hear_consent",
                    "Specify a live playback excerpt or separately authorized stopped-project audition.")
            }
        } else if scene.playing {
            throw Problem("hear_prepare", "Check audio access while stopped.")
        }
        let client = getppid()
        let cancelled = OperationCancellation()
        var userIntervened = false
        func alive() throws {
            if cancelled.cancelled || client <= 1 || getppid() != client {
                throw Problem("hear_cancelled", "The listener disconnected.")
            }
            if pass && session.inputIssue != nil {
                userIntervened = true
                throw Problem("user_input", "A Logic gesture or text edit interrupted the audition.")
            }
        }
        let tap = LogicOutputTap(route: scene.route, muted: pass || (op == "prepare" && a["bar"] != nil))
        defer { _ = tap.close() }
        try tap.start(duration)
        let prepared = try Scene(session, a)
        guard prepared.plan(a) == scene.plan(a) && prepared.route == scene.route else {
            throw Problem(
                "hear_changed", "Project, transport or process changed while establishing the private output.")
        }
        try alive()
        if op == "prepare" {
            let closed = tap.close()
            guard closed else { throw Problem("hear_cleanup", "Unable to confirm complete tap shutdown.") }
            return verified(
                [
                    "project": scene.project, "pid": scene.route.pid, "sampleRate": tap.rate, "framesCopied": 0,
                    "closed": closed, "transportChanged": false,
                ],
                "A Logic-only audio stream supplied callbacks. No PCM copied. This does not prove that non-silent sound will be available."
            )
        }
        var moved = false
        var requested = false
        var cleaned = false
        func restore() throws {
            guard !cleaned, pass else { return }
            cleaned = true
            session.refresh()
            try session.verifyPID()
            let w = try session.checkProject(a)
            let bar = try Toolbar(w)
            guard session.soleSurfaceProject(w), bar.toggle("record") == false else {
                throw Problem("hear_restore", "Project or recording changed. Inspect the transport immediately.")
            }
            if requested && bar.toggle("play") == true {
                try bar.control("stop").action(stoppingTransport: true)
            } else if requested && bar.toggle("play") == false {
                userIntervened = true
            }
            guard
                waitFor(1.3, step: 35, { bar.toggle("play") == false && bar.toggle("record") == false ? true : nil })
                    == true
            else {
                session.refresh()
                throw Problem(
                    "hear_restore",
                    "Stop not confirmed. Check Logic for an alert and inspect transport. Do not repeat playback.",
                    compact([
                        "stopConfirmed": false, "play": bar.toggle("play"), "record": bar.toggle("record"),
                        "position": bar.snapshot().str("position"), "blockingWindow": session.modalWindow?.key,
                        "projectUnchanged": session.projectKey == a.str("project"), "audioDiscarded": true,
                    ]))
            }
            if moved || requested {
                guard !userIntervened, session.inputIssue == nil, !session.app.isHidden, session.modalWindow == nil
                else {
                    throw Problem(
                        "hear_restore", "User takeover. Stopped the audition without moving the playhead again.")
                }
                let now = try transport(session, a, play: false)
                if key(now) != key(scene.time) {
                    let back = try Toolbar(session.checkProject(a))
                    guard try back.setPosition(scene.time).str("status") == "verified" else {
                        throw Problem(
                            "hear_restore", "Could not confirm restoration of the previous playhead.",
                            ["expected": scene.time])
                    }
                }
                if let tick = scene.rulerTick {
                    let w = try session.checkProject(a)
                    _ = try MusicalClock(w).change(to: tick, in: w, session: session)
                }
                guard key(try transport(session, a, play: false)) == key(scene.time) else {
                    throw Problem("hear_restore", "Check the project position.", ["expected": scene.time])
                }
            }
        }
        var start = scene.time
        var last = scene.time
        var checks = 0
        do {
            if pass {
                let w = try session.allowProjectWrite(a, stopRequired: true)
                let toolbar = try Toolbar(w)
                _ = try toolbar.control("stop")
                _ = try toolbar.control("play")
                var pos: Obj = ["bar": a.int("bar"), "beat": a.int("beat", 1)]
                for k in ["division", "tick"] where scene.time[k] != nil { pos[k] = 1 }
                if key(pos) != key(scene.time) {
                    moved = true
                    guard try toolbar.setPosition(pos).str("status") == "verified" else {
                        throw Problem("hear_seek", "Cannot reach the requested bar.")
                    }
                }
                if a["absoluteTick"] != nil {
                    moved = true
                    let ruler = try MusicalClock(w)
                    _ = try ruler.change(to: a.int("absoluteTick", -1), in: w, session: session)
                }
                start = try transport(session, a, play: false)
                if let clock = try? MusicalClock(w) { start["absoluteTick"] = clock.tick }
                guard
                    a["absoluteTick"] != nil
                        ? start.int("absoluteTick", -1) == a.int("absoluteTick", -2)
                            && start.int("bar") == a.int("bar") && start.int("beat") == a.int("beat", 1)
                        : key(start) == key(pos)
                else {
                    throw Problem("hear_seek", "Bar, beat or tick does not match the requested position.")
                }
                try alive()
                try tap.check()
                guard try LogicAudioRoute(session) == scene.route else {
                    throw Problem("hear_changed", "Output route changed.")
                }
                let control = try Toolbar(session.allowProjectWrite(a, stopRequired: true))
                tap.arm()
                requested = true
                guard try control.setToggle("play", true).str("status") == "verified" else {
                    throw Problem("hear_play", "Could not confirm playback.")
                }
            } else {
                start = try transport(session, a, play: true)
                tap.arm()
            }
            let deadline = ProcessInfo.processInfo.systemUptime + Double(duration) / 1000 + 0.85
            repeat {
                try alive()
                last = try transport(session, a, play: true)
                guard try LogicAudioRoute(session) == scene.route else {
                    throw Problem("hear_changed", "Audio source changed.")
                }
                try tap.check()
                if !a.str("soloTrack").isEmpty && checks % 3 == 0 {
                    let now = try Arrangement(session.checkProject(a)).tracks.filter {
                        $0.controls["solo"]?.number == 1
                    }
                    guard now.count == 1, now[0].ref == a.str("soloTrack"), now[0].name == a.str("expectedName")
                    else {
                        throw Problem("hear_solo_changed", "Solo target changed. Discard audio.")
                    }
                }
                checks += 1
                if tap.complete { break }
                ms(42)
            } while ProcessInfo.processInfo.systemUptime < deadline
            try restore()
        } catch {
            let initial = error as? Problem
            var failure =
                initial ?? Problem("hear_interrupted", "Capture interrupted. Verify transport before continuing.")
            do { try restore() } catch let cleanup as Problem { failure = cleanup }
            // Capture the last known clock and a fresh readback, without a
            // second stop request or any attempt to dismiss a host alert.
            session.refresh()
            var details = failure.details
            details["interruption"] = initial?.code
            details["audioDiscarded"] = true
            details["lastConfirmedPosition"] = checks > 0 ? last : start
            details["clockChecks"] = checks
            details["playRequested"] = requested
            details["blockingWindow"] = session.modalWindow?.key
            details["blockingSubrole"] = session.modalWindow?.element.subrole
            details["projectUnchanged"] = session.projectKey == a.str("project")
            if pass {
                details["stopConfirmed"] = false
                details["playheadRestored"] = false
                if let w = try? session.checkProject(a), session.soleSurfaceProject(w),
                    let live = try? Toolbar(w), (try? session.verifyPID()) != nil
                {
                    let play = live.toggle("play")
                    let record = live.toggle("record")
                    let stopped = play == false && record == false
                    let position = Self.position(live.snapshot())
                    details["play"] = play
                    details["record"] = record
                    details["stopConfirmed"] = stopped
                    details["position"] = position
                    if stopped && key(position) == key(scene.time) {
                        details["playheadRestored"] =
                            scene.rulerTick == nil || (try? Scene(session, a).rulerTick) == scene.rulerTick
                    }
                }
            }
            throw Problem(failure.code, failure.message, details)
        }
        let (audio, clock) = try tap.finish()
        guard tap.close() else { throw Problem("hear_cleanup", "Could not confirm private stream teardown.") }
        let after = try Scene(session, a)
        let dirtyChanged = after.context.flag("dirty") != scene.context.flag("dirty")
        guard after.signature == scene.signature, after.route == scene.route, after.playing == scene.playing,
            !pass || after.rulerTick == scene.rulerTick,
            !dirtyChanged || (pass && a.flag("reviewDirty") && after.context.flag("dirty")),
            !pass || key(after.time) == key(scene.time), checks > 0
        else {
            throw Problem(
                "hear_changed", "Visible routing, layout, project or transport changed. No audio delivered.")
        }
        let raw = try StudioMeasurement(audio)
        guard raw.peak > 1e-7 else {
            throw Problem(
                "hear_silent",
                "No usable Logic signal. Check the chosen region, routing or system permission. No alternative file was used.",
                ["playheadRestored": pass, "closed": true])
        }
        let gain = min(0, studioDb(0.999 / raw.peak))
        let (wav, converted) = try audio.audition(gainDb: gain, frameLimit: 5_760_000)
        var out = scene.publicState
        out.merge(clock) { _, v in v }
        var h = SHA256()
        audio.left.withUnsafeBytes { h.update(bufferPointer: $0) }
        audio.right.withUnsafeBytes { h.update(bufferPointer: $0) }
        out["float32PlanarSHA256"] = h.finalize().map { String(format: "%02x", $0) }.joined()
        out["method"] = op
        out["editedAfter"] = after.context.flag("dirty")
        out["reviewRequired"] = dirtyChanged
        out["tickRestored"] = pass && scene.rulerTick != nil && after.rulerTick == scene.rulerTick
        out["restoredTick"] = after.rulerTick ?? -1
        out["observedStart"] = start
        out["observedEnd"] = last
        out["clockChecks"] = checks
        out["channels"] = 2
        out["sampleRate"] = audio.rate
        out["frames"] = audio.count
        out["seconds"] = audio.duration
        out["gainDb"] = gain
        out["sourceLevels"] = raw.item
        out["preview"] = converted.item
        out["sha256"] = studioDigest(wav)
        out["closed"] = true
        out["playheadRestored"] = pass
        out["transportTouched"] = pass
        out["requestedMuteDuringTap"] = pass
        out["plan"] = a.str("plan")
        out["_audio"] = wav.base64EncodedString()
        return verified(
            out,
            "Continuous stereo PCM from only this running Logic process. Rechecked process, device, project and visible layout. The WAV uses the source rate and only peak protection if necessary. Musical positions are observed LCD readings, not sample-accurate boundaries."
        )
    }
}

final class OperationCancellation: @unchecked Sendable {
    private let lock = NSLock()
    private var wasCancelled = false
    private let source: DispatchSourceSignal
    var cancelled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return wasCancelled
    }
    init() {
        signal(SIGUSR1, SIG_IGN)
        source = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .global(qos: .userInitiated))
        source.setEventHandler { [weak self] in
            guard let self else { return }
            self.lock.lock()
            self.wasCancelled = true
            self.lock.unlock()
        }
        source.resume()
    }
    deinit { source.cancel() }
}
