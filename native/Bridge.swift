import AppKit
import Foundation

@main
struct LogicBridge {
    // The MCP process checks the current action and its scope at dispatch.
    // Tool arguments and stored receipts cannot answer the private fd 3 challenge.
    static func requireActionAuthorization(_ input: Obj) throws {
        guard input.flag("permissionPipe") else {
            throw Problem("switch_consent", "Use the active MCP connection to authorize this action.")
        }
        let pipe = FileHandle(fileDescriptor: 3, closeOnDealloc: false)
        try pipe.write(contentsOf: Data([63]))
        guard try pipe.read(upToCount: 1) == Data([89]) else {
            throw Problem("switch_consent", "Authorization expired, was revoked or does not cover this action.")
        }
    }

    static func run(_ input: Obj) throws -> Obj {
        let operation = try input.require("op")
        let a = input["args"] as? Obj ?? [:]
        try ControlMode.policy(operation, a)
        try ControlMode.checkDispatch(operation, a)
        if operation == "transcriptionAudio" && a.str("action") == "compare" {
            return try TranscriptionAudio.compare(a)
        }
        if operation == "dictionary" { return try UnitDictionary.handle(a) }
        if operation == "template" { return try TemplatePackage.handle(a) }
        if operation == "mode" { return ControlMode.status() }
        if operation == "mapping" && a.str("action") == "catalog" { return EditBinding.catalog(a) }
        if operation == "progress" { return try PilotUnits.display(a) }
        if operation == "doctor" { return Session.doctor() }
        if operation == "commands" && a.str("action") == "cached" { return try CommandCatalog.cached(a) }
        if operation == "patch" { return try PresetVariant.handle(a) }
        if operation == "rack" {
            if ControlMode.read["rack"]?.contains(a.str("action")) == true { return try RackControl.handle(a) }
            let lock = try ExclusiveAccess()
            defer { lock.release() }
            return try RackControl.handle(a)
        }
        if operation == "vital" { return try VitalWorkbench.run(a) }
        if operation == "automation" { return try TimelineReader.handle(a) }
        if operation == "library" { return try library(a) }
        if operation == "synth"
            && ["list", "parameters", "presets", "bindings", "inspectPreset", "comparePresets"].contains(
                a.str("action"))
        {
            return try SynthCatalog.handle(a)
        }
        if operation == "package" { return try packageInfo(a) }
        if operation == "bounce", a.str("action") == "status" { return try BounceReceipt.status(a) }
        if operation == "audio" { return try analyzeAudio(a) }
        if operation == "hear" {
            guard #available(macOS 14.2, *) else {
                throw Problem("hear_version", "Logic process taps require macOS 14.2 or later.")
            }
            let lock = try ExclusiveAccess()
            defer { lock.release() }
            return try ProjectHearing.run(a)
        }
        if operation == "sample" { return try BridgeSample.run(a) }
        if operation == "mix" { return try StudioMix.run(a) }
        if operation == "match" { return try ToneMatch.run(a) }
        if operation == "reference" { return try StudioReference.run(a) }
        if operation == "ear", a.str("action") == "challenge" { return try EarSignal.issue(a) }
        if operation == "listen" { return try Listening.read(a) }
        if operation == "live_midi" && a.str("action") == "ports" {
            return observed(["inputs": LogicEndpoint.available().map(\.item)])
        }
        if operation == "au" || operation == "midi_fx", ControlMode.read[operation]?.contains(a.str("action")) == true
        {
            return try PilotUnits.handle(a, midi: operation == "midi_fx")
        }
        if operation == "surface", a.str("action") == "status" { return try SurfaceService.handle(a) }
        if operation == "curve", a.str("action") != "apply" { return try BridgeCurve.handle(a) }
        let lock = try ExclusiveAccess()
        if operation == "master", a.str("action") == "status" {
            defer { lock.release() }
            return observed(["idle": true])
        }
        if operation == "masterReload" {
            defer { lock.release() }
            return try MasterReload.handle(a) {
                try requireActionAuthorization(input)
            }
        }
        if operation == "curve" {
            defer { lock.release() }
            return try BridgeCurve.handle(a)
        }
        if operation == "au" || operation == "midi_fx" {
            defer { lock.release() }
            return try PilotUnits.handle(a, midi: operation == "midi_fx")
        }
        if operation == "project", a.str("action") == "save", !ControlMode.interactive {
            defer { lock.release() }
            if a.flag("_focusedSave") {
                guard input.flag("permissionPipe") else {
                    throw Problem("save_scope", "Prepare the attached named master.")
                }
                return try NamedSave.run(Session(), a) { try requireActionAuthorization(input) }
            }
            guard a.flag("confirm"), !a.str("project").isEmpty, !a.str("session").isEmpty,
                !a.str("checkpoint").isEmpty, a.str("path").isEmpty
            else {
                throw Problem(
                    "save_guard",
                    "Background save needs the current named project, fresh checkpoint, surface session and confirm. Paths require Save As."
                )
            }
            return try SurfaceService.handle(a)
        }
        if operation == "surface" {
            defer { lock.release() }
            return try SurfaceService.handle(a)
        }
        if operation == "project", a.str("action") == "launch" {
            defer { lock.release() }
            return try launchLogic()
        }
        defer { lock.release() }
        let s = try Session()
        switch operation {
        case "notes": return try s.syncNotes(a)
        case "edit": return try s.edit(a)
        case "mapping": return try s.mapping(a)
        case "sync": return try s.importTimeline(a)
        case "snapshot": return try s.snapshot(a)
        case "dialog": return try s.alerts(a)
        case "state":
            var data = s.overview()
            if let w = s.arrange, let b = try? Toolbar(w) { data["transport"] = b.snapshot() }
            return observed(data)
        case "transport": return try s.transport(a)
        case "batch": return try s.plan(a)
        case "history":
            if ControlMode.interactive && (a["expectedLayout"] != nil || a["resultLayout"] != nil) {
                throw Problem("history_mode", "Use background mode for layout-guarded history.")
            }
            return try ControlMode.interactive ? s.history(a) : s.backgroundHistory(a)
        case "tracks": return try s.trackCommand(a)
        case "regions": return try s.regionCommand(a)
        case "events": return try s.eventCommand(a)
        case "menu": return try s.menu(a)
        case "options": return try s.options(a)
        case "inspect": return try s.inspect(a)
        case "screen": return try s.screenshot(a)
        case "gesture": return try s.gesture(a)
        case "key": return try s.key(a)
        case "commands": return try s.commands(a)
        case "synth": return try s.synthEditor(a)
        case "plugins":
            if ["snapshot", "preview", "apply"].contains(a.str("action")) {
                return try s.synthEditor(a, thirdParty: true)
            }
            return try s.plugins(a)
        case "mixer": return try s.mixer(a)
        case "ui": return try s.ui(a)
        case "project":
            if a.str("action") == "loadVersion" {
                return try s.loadVersion(a, authorize: { try requireActionAuthorization(input) })
            }
            if ["open", "new", "templates", "close"].contains(a.str("action")), s.projectKey != nil {
                throw Problem(
                    "switch_consent",
                    "Use an approved loadVersion to replace an open project. Close it manually before creating another."
                )
            }
            return try s.project(a)
        case "live_midi": return try s.liveMidi(a)
        case "files": return try s.files(a)
        case "transfer": return try s.transfer(a)
        case "bounce": return try s.bounce(a)
        default: throw Problem("unknown_operation", "No matching native operation.")
        }
    }
    // A private pipe owned by one stdio server. Read-only even when the
    // caller has enabled interactive mode. No AX handles survive a request.
    static func serveReads() {
        let stdout = FileHandle.standardOutput
        stdout.write(Data("LP-READ-1\n".utf8))
        let views = Set(["state", "snapshot", "doctor", "mode"])
        let queries = [
            "tracks": "list", "regions": "list", "events": "list",
            "mixer": "list", "plugins": "windows", "template": "inspect", "transport": "get",
        ]
        while let line = readLine() {
            autoreleasepool {
                _ = RunLoop.current.run(mode: .default, before: Date())
                Dispatch.writes.removeAll()
                let out: Obj
                do {
                    guard line.utf8.count <= 65536,
                        let input = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? Obj,
                        let args = input["args"] as? Obj
                    else { throw Problem("invalid_input", "Expected a short read request.") }
                    let op = input.str("op")
                    guard views.contains(op) || queries[op] == args.str("action") else {
                        throw Problem("read_only", "This pipe accepts read operations only.")
                    }
                    out = try run(input)
                } catch let p as Problem { out = Dispatch.failure(p) } catch {
                    out = Dispatch.failure(Problem("native_error", error.localizedDescription))
                }
                let data =
                    (try? JSONSerialization.data(
                        withJSONObject: out, options: [.sortedKeys, .withoutEscapingSlashes]))
                    ?? Data(#"{"status":"uncertain","code":"encoding"}"#.utf8)
                stdout.write(data)
                stdout.write(Data([10]))
            }
        }
    }
    static func main() {
        if CommandLine.arguments.dropFirst().first == "--master-lock" {
            MasterLock.run()
            return
        }
        if CommandLine.arguments.dropFirst().first == "--serve-reads" {
            serveReads()
            return
        }
        if CommandLine.arguments.dropFirst().first == "--progress-panel" {
            ProgressPanel.run()
            return
        }
        if CommandLine.arguments.dropFirst().first == "--serve-surface" {
            do { try SurfaceService.listen() } catch {
                FileHandle.standardError.write(Data(String(describing: error).utf8))
                exit(1)
            }
            return
        }
        var out: Obj
        var before: VisibilitySample?
        do {
            let d = FileHandle.standardInput.readDataToEndOfFile()
            guard d.count <= 16_777_216, let o = try JSONSerialization.jsonObject(with: d) as? Obj else {
                throw Problem("invalid_input", "Expected a JSON object.")
            }
            if !ControlMode.interactive
                && [
                    "transport", "tracks", "regions", "batch", "mixer", "events", "ui", "project", "plugins",
                    "notes", "edit", "mapping", "live_midi", "surface", "au", "curve", "midi_fx", "synth", "history",
                    "rack", "hear",
                ].contains(o.str("op"))
            {
                let args = o["args"] as? Obj ?? [:]
                if ControlMode.allowed[o.str("op")]?.contains(args.str("action")) == true {
                    before = VisibilitySample()
                }
            }
            out = try run(o)
        } catch let p as Problem { out = Dispatch.failure(p) } catch {
            out = Dispatch.failure(Problem("native_error", error.localizedDescription))
        }
        before?.annotate(&out)
        if out.str("status") == "uncertain" || out.str("status") == "partial" {
            out.removeValue(forKey: "_audio")
            out.removeValue(forKey: "_clips")
        }
        let fallback = Data(
            #"{"status":"uncertain","code":"encoding","message":"Result serialization failed. Inspect state."}"#.utf8)
        let bytes =
            (try? JSONSerialization.data(withJSONObject: out, options: [.sortedKeys, .withoutEscapingSlashes]))
            ?? fallback
        FileHandle.standardOutput.write(bytes)
    }
}
