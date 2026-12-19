import AVFoundation
import AppKit
import CoreMIDI
import Foundation

private struct CheckFailure: Error, CustomStringConvertible {
    let description: String
}

@main
struct NativeChecks {
    private static var count = 0
    private static func check(_ message: String, _ condition: @autoclosure () -> Bool) throws {
        guard condition() else { throw CheckFailure(description: message) }
        count += 1
        print("ok \(count) - \(message)")
    }
    private static func fails(_ code: String, _ body: () throws -> Void) throws {
        do {
            try body()
            throw CheckFailure(description: "Expected \(code)")
        } catch let p as Problem {
            try check("refuses \(code)", p.code == code)
        }
    }
    static func main() {
        do { try run() } catch {
            FileHandle.standardError.write(Data("Native test failed: \(error)\n".utf8))
            exit(1)
        }
    }
    static func edits() throws {
        typealias Clip = EditLayout.Clip
        typealias Lane = EditLayout.Lane
        func c(_ start: Int, _ end: Int, _ name: String = "Test") -> Clip {
            .init(name: name, kind: "midi", start: start, end: end, bounds: "\(start),\(end)")
        }
        func scene(_ entries: [Clip]) -> EditLayout {
            EditLayout(
                lanes: [Lane(name: "Bass", clips: entries), Lane(name: "Second", clips: [c(0, 2, "Other")])], meter: 4
            )
        }
        let main = scene([c(0, 8), c(18, 20)])
        func indicator(
            _ role: String = "AXDialog", _ control: String = "WindowSharingSessionButton", modal: Bool = false,
            focused: Bool = false, width: CGFloat = 66, extra: Bool = false
        ) -> Bool {
            var controls = [("AXButton", control)]
            if extra { controls.append(("AXButton", "Cancel")) }
            return sharingIndicator(
                role, title: "Window", frame: CGRect(x: 1, y: 2, width: width, height: 20), modal: modal, main: false,
                focused: focused, document: "", controls: controls)
        }
        try check("incidental sharing indicator", indicator())
        try check(
            "sheets and real prompts still block",
            !indicator("AXSheet") && !indicator("AXDialog", "OK") && !indicator(extra: true))
        try check(
            "modal, large or focused windows still block",
            !indicator(modal: true) && !indicator(focused: true) && !indicator(width: 250))
        try check(
            "only exact named document Save",
            NamedSave.matches(path: ["文件", "保存"], key: "S", modifiers: 0, enabled: true, branch: false))
        try check(
            "no Save As or inactive command",
            !NamedSave.matches(path: ["File", "Save As…"], key: "S", modifiers: 1, enabled: true, branch: false)
                && !NamedSave.matches(path: ["File", "Save"], key: "S", modifiers: 0, enabled: false, branch: false))
        try check(
            "no other menu, submenu or shortcut",
            !NamedSave.matches(path: ["Edit", "Save"], key: "S", modifiers: 0, enabled: true, branch: false)
                && !NamedSave.matches(path: ["File", "Save"], key: "S", modifiers: 0, enabled: true, branch: true)
                && !NamedSave.matches(path: ["File", "Save"], key: "X", modifiers: 0, enabled: true, branch: false))
        try check("whole-beat units", EditLayout.unit(["bar": 3, "beat": 2], meter: 4) == 9)
        try check("tick is never rounded", EditLayout.unit(["bar": 9, "beat": 1, "tick": 35], meter: 4) == nil)
        try check(
            "reject inconsistent division", EditLayout.unit(["bar": 2, "beat": 1, "division": 3], meter: 4) == nil)
        try check("no invented timebase", EditLayout.beats("6/8") == 0)
        try check("meter identity", EditLayout.beats("3/4") == 3)
        try check("session layout fingerprint repeatable", main.key == scene([c(0, 8), c(18, 20)]).key)
        for (op, expected) in [
            ("split", [c(0, 4), c(4, 8)]), ("trimStart", [c(4, 8)]),
            ("trimEnd", [c(0, 4)]), ("duplicate", [c(0, 8), c(8, 16)]), ("moveToPlayhead", [c(4, 12)]),
            ("nameFromTrack", [c(0, 8, "Bass")]),
        ] {
            let wanted = try main.predict(op, lane: 0, index: 0, at: 4)
            let final = scene(expected + [c(18, 20)])
            try check(
                "exclusive layout proof " + op,
                main.proof(final, op: op, lane: 0, index: 0, expected: wanted, selectedLane: 0) != nil)
            try check(
                "reject unchanged " + op,
                main.proof(main, op: op, lane: 0, index: 0, expected: wanted, selectedLane: 0) == nil)
            var other = final
            other.lanes[1].clips = []
            try check(
                "surprise change outside target " + op,
                main.proof(other, op: op, lane: 0, index: 0, expected: wanted, selectedLane: 0) == nil)
            var extra = final
            extra.lanes[0].clips.append(c(24, 26))
            try check(
                "surprise change within lane " + op,
                main.proof(extra, op: op, lane: 0, index: 0, expected: wanted, selectedLane: 0) == nil)
        }
        var captured = main
        captured.lanes[0].clips.append(c(33, 35))
        try check(
            "flashback creates a MIDI region",
            main.proof(captured, op: "captureMIDI", lane: 0, index: -1, expected: [], selectedLane: 0)?.flag(
                "notesVerified") == false)
        captured.lanes[0].clips.append(c(36, 40))
        try check(
            "flashback refuses extra takes",
            main.proof(captured, op: "captureMIDI", lane: 0, index: -1, expected: [], selectedLane: 0) == nil)
        var duplicate = main
        duplicate.lanes.insert(.init(name: "Bass", clips: []), at: 1)
        try check(
            "one copied track",
            main.proof(duplicate, op: "duplicateTrack", lane: 0, index: -1, expected: [], selectedLane: 1) != nil)
        try check(
            "no assumed choice",
            main.proof(duplicate, op: "duplicateTrack", lane: 0, index: -1, expected: [], selectedLane: 0) == nil)
        try check(
            "no assumed content",
            main.proof(duplicate, op: "duplicateContents", lane: 0, index: -1, expected: [], selectedLane: 1) == nil)
        try fails("edit_overlap") { _ = try main.predict("moveToPlayhead", lane: 0, index: 0, at: 14) }
        try fails("edit_overlap") {
            _ = try scene([c(0, 8), c(12, 20)]).predict("duplicate", lane: 0, index: 0, at: 4)
        }
        try fails("edit_position") { _ = try main.predict("moveToPlayhead", lane: 0, index: 0, at: 0) }
        for cut in [-1, 0, 8, 23] {
            try fails("edit_boundary") { _ = try main.predict("split", lane: 0, index: 0, at: cut) }
        }
        var grouped = main
        grouped.lanes.insert(.init(name: "Group", clips: []), at: 0)
        for method in ["folderStack", "summingStack"] {
            try check(
                "requires added empty parent " + method,
                main.proof(grouped, op: method, lane: 0, index: -1, expected: [], selectedLane: 0) != nil)
            try check(
                "unchanged is not grouped " + method,
                main.proof(main, op: method, lane: 0, index: -1, expected: [], selectedLane: 0) == nil)
        }
        try check(
            "flatten preserves contents",
            grouped.proof(main, op: "flattenStack", lane: 0, index: -1, expected: [], selectedLane: nil) != nil)
        try check(
            "never remove a populated lane",
            grouped.proof(main, op: "deleteEmptyTrack", lane: 1, index: -1, expected: [], selectedLane: nil) == nil)
        let a: Obj = ["pitch": 65, "velocity": 42, "event": "id1", "row": 1, "selected": false]
        let again: Obj = ["pitch": 65, "velocity": 42, "event": "id2", "row": 2, "selected": true]
        let b: Obj = ["pitch": 60, "velocity": 50, "row": 1]
        let delta = try EventMutation.difference([a], [b, again])
        try check("note delta tolerates row identities changing", delta == 0)
        try fails("note_identity") { _ = try EventMutation.difference([a], [again, a]) }
        try fails("note_count") { _ = try EventMutation.difference([a], [b]) }
        try fails("note_identity") { _ = try EventMutation.difference([a], [b, b]) }
        let sec = try UnitDictionary.convert(4, 250, "ms")
        try check("AU milliseconds", sec == 0.25 && UnitDictionary.physical(4, sec)["ms"] == 250)
        let hz = try UnitDictionary.convert(8, 1.7, "kHz")
        try check("AU frequency", hz == 1700)
        let gain = try UnitDictionary.convert(14, -6, "dB")
        try check("AU level round trip", abs((UnitDictionary.physical(14, gain)["dB"] ?? 0) + 6) < 1e-7)
        try fails("dictionary_unit") { _ = try UnitDictionary.convert(0, 50, "percent") }
        try fails("dictionary_unit") { _ = try UnitDictionary.convert(4, -2, "dB") }
        let assigned = EditBinding.all
        try check("unique assignments", Set(assigned.map(\.cc)).count == assigned.count)
        try check("unique operations", Set(assigned.map(\.operation)).count == assigned.count)
        for cmd in assigned {
            try check(
                "fixed CC " + cmd.operation, cmd.message == [0xbe, cmd.cc, 127] && (102...118).contains(cmd.cc))
            try check("no fuzzy action " + cmd.operation, cmd.recognizes(cmd.zh) && !cmd.recognizes(cmd.zh + "?"))
        }
        try fails("edit_operation") { _ = try EditBinding.find("open") }
        for key in BackgroundSwitch.names {
            var request: Obj = [
                "project": "p", "track": "t", "expectedName": "X", "enabled": true, "expectedEnabled": false,
                "action": key,
            ]
            try fails("switch_intent") { _ = try BackgroundSwitch.validate(request) }
            request["confirm"] = true
            if key == "monitor" || key == "arm" {
                try fails("switch_input") { _ = try BackgroundSwitch.validate(request) }
                request["allowInput"] = true
                try fails("switch_input") { _ = try BackgroundSwitch.validate(request) }
                request["allowSound"] = true
            }
            let value = try BackgroundSwitch.validate(request)
            try check("armed switch review " + key, value == key)
        }
    }
    static func outputAudio() throws {
        func push(_ out: OutputBuffer, _ position: Double, _ samples: [Float], channels: UInt32 = 2) {
            var time = AudioTimeStamp()
            time.mFlags = .sampleTimeValid
            time.mSampleTime = position
            var data = samples
            data.withUnsafeMutableBytes { memory in
                var list = AudioBufferList(
                    mNumberBuffers: 1,
                    mBuffers: AudioBuffer(
                        mNumberChannels: channels, mDataByteSize: UInt32(memory.count), mData: memory.baseAddress))
                out.accept(&list, time)
            }
        }
        let good = OutputBuffer(4)
        push(good, 164, [0.2, -0.2])
        try check("no samples before arming", good.frames == 0 && good.received == 1)
        good.armed = true
        push(good, 300, [1, -1, 0.3, -0.3])
        push(good, 302, [0.8, 0.1, 0.6, -0.7, 0.9, -0.9])
        let stereo = try good.finish(48000)
        try check(
            "preserve channel order, no samples after requested length",
            stereo.left == [1, 0.3, 0.8, 0.6] && stereo.right == [-1, -0.3, 0.1, -0.7])
        try check("continuous source sequence", good.first == 300 && good.last == 304 && good.blocks == 2)
        good.clear()
        try check("private window cleared", (0..<4).allSatisfy({ good.left[$0] == 0 && good.right[$0] == 0 }))
        for problem in ["gap", "repeat", "nan", "missing", "badStereo"] {
            let x = OutputBuffer(2)
            x.armed = true
            push(x, 10, [1, 1])
            switch problem {
            case "gap": push(x, 13, [1, 1])
            case "repeat": push(x, 10, [1, 1])
            case "nan": push(x, 11, [Float.nan, 1])
            case "badStereo": push(x, 11, [1, 1], channels: 1)
            default: break
            }
            try fails("hear_gap") { _ = try x.finish(48000) }
        }
        let planar = OutputBuffer(2)
        var time = AudioTimeStamp()
        time.mFlags = .sampleTimeValid
        let list = AudioBufferList.allocate(maximumBuffers: 2)
        defer { free(list.unsafeMutablePointer) }
        var left: [Float] = [0.5, -0.5]
        var right: [Float] = [0.2, -0.2]
        left.withUnsafeMutableBytes { l in
            right.withUnsafeMutableBytes { r in
                list[0] = AudioBuffer(mNumberChannels: 1, mDataByteSize: 8, mData: l.baseAddress)
                list[1] = AudioBuffer(mNumberChannels: 1, mDataByteSize: 8, mData: r.baseAddress)
                planar.armed = true
                planar.accept(UnsafePointer(list.unsafeMutablePointer), time)
            }
        }
        let separate = try planar.finish(44100)
        try check("noninterleaved stereo frames", separate.left == left && separate.right == right)
        for k in EarSignal.tasks.keys {
            let a = EarSignal.create(k, subtle: false, high: true, hz: 300, seed: 3)
            let b = EarSignal.create(k, subtle: false, high: false, hz: 300, seed: 3)
            try check("distinct procedural audio " + k, a.left != b.left && a.count == 48000)
        }
    }
    static func archiveReuse() throws {
        let root = fm.temporaryDirectory.appendingPathComponent("LogicPilot-checkpoint-\(UUID().uuidString)")
        let packages = root.appendingPathComponent("备份")
        let source = root.appendingPathComponent("Song.logicx")
        let data = "Alternatives/000/ProjectData"
        let file = source.appendingPathComponent(data)
        let writes = Dispatch.writes
        defer {
            Dispatch.writes = writes
            try? fm.removeItem(at: root)
        }
        try fm.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try fm.createDirectory(at: packages, withIntermediateDirectories: false)
        try Data("orig".utf8).write(to: file)
        func make(_ id: String = "project-a") throws -> Obj {
            try Archive.make(source: source, project: id, root: packages)
        }
        let original = try make()
        let duplicate = try make()
        try check(
            "same verified checkpoint reused",
            !original.flag("reused") && duplicate.flag("reused")
                && duplicate.str("path") == original.str("path")
                && duplicate.str("checkpoint") == original.str("checkpoint"))
        let fresh = try make("project-b")
        try check("unrelated project identity never reused", !fresh.flag("reused"))
        let backup = URL(fileURLWithPath: original.str("path")).appendingPathComponent(data)
        try Data("edit".utf8).write(to: backup)
        let isolated = try Data(contentsOf: file) == Data("orig".utf8)
        let replacement = try make()
        try check(
            "tampered backup rejected without changing source",
            isolated && !replacement.flag("reused") && replacement.str("checkpoint") != original.str("checkpoint"))
        let receipt = URL(fileURLWithPath: replacement.str("path")).deletingLastPathComponent()
            .appendingPathComponent("receipt.json")
        var wrong = replacement
        wrong["path"] = source.path
        try JSONSerialization.data(withJSONObject: wrong).write(to: receipt)
        let repaired = try make()
        try check("untrusted checkpoint path skipped", !repaired.flag("reused"))
        let saved = URL(fileURLWithPath: repaired.str("path"))
        try Data("changed".utf8).write(to: file)
        let changed = try make()
        let intact = try Data(contentsOf: saved.appendingPathComponent(data)) == Data("orig".utf8)
        let count = try fm.contentsOfDirectory(atPath: packages.path).count
        try check(
            "new digest gets a new checkpoint while older copies remain",
            !changed.flag("reused") && intact && count == 5)
    }
    /// Only the host is simulated. The exchange, directory protections,
    /// package checksums and inode checks run on real temporary bundles.
    static func masterReload() throws {
        // These are observations only. A timeout or placeholder cannot be
        // counted as a closed window, or join two otherwise stable samples.
        for code in ["gui_unavailable", "windows_inaccessible", "master_windows"] {
            var reads = 0
            let stable = try MasterReload.stableWindow(seconds: 1, step: 0, consecutive: 3) {
                reads += 1
                if reads == 3 { throw Problem(code, "Transient AX tree") }
                if reads == 5 { return nil }
                return reads > 6 ? "new" : "old"
            }
            try check("fresh identity after " + code, stable == "new" && reads == 9)
            let unavailable = try MasterReload.stableWindow(seconds: 0, step: 0, consecutive: 1) {
                throw Problem(code, "Still unavailable")
            }
            try check("AX gap never proves closure", unavailable == nil)
        }
        for code in ["master_document", "instance_changed", "master_prompt", "user_input", "master_busy"] {
            var reads = 0
            try fails(code) {
                _ = try MasterReload.stableWindow(seconds: 1, step: 0, consecutive: 1) {
                    reads += 1
                    throw Problem(code, "Stop")
                }
            }
            try check("do not retry " + code, reads == 1)
        }
        final class Host: MasterReload.Host {
            var sends: [String] = []
            var afterClose: () throws -> Void = {}
            var failedOpen = false
            func ready() throws {}
            func requireClosed() throws {}
            func closeClean(_ onSend: () -> Void) throws {
                onSend()
                sends.append("close")
                try afterClose()
            }
            func reopen(_ onSend: () -> Void) throws -> String {
                onSend()
                sends.append("reopen")
                if failedOpen { throw Problem("test_open", "Interrupted") }
                return "reloaded"
            }
        }
        let savedWrites = Dispatch.writes
        defer { Dispatch.writes = savedWrites }
        let folder = fm.temporaryDirectory.appendingPathComponent("LogicPilot-swap-\(UUID().uuidString)")
        try fm.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: folder) }
        let root = try MasterReload.canonical(folder.path)
        let main = root.appendingPathComponent("主工程.logicx")
        let stage = root.appendingPathComponent(".logic-pilot")
            .appendingPathComponent(MasterReload.workspaceKey(main.path))
            .appendingPathComponent("work-" + UUID().uuidString.lowercased())
        for parent in [root.appendingPathComponent(".logic-pilot"), stage.deletingLastPathComponent(), stage] {
            try fm.createDirectory(
                at: parent, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        }
        let candidate = stage.appendingPathComponent(main.lastPathComponent)
        let data = "Alternatives/000/ProjectData"
        for (path, value) in [(main, "before"), (candidate, "after")] {
            let file = path.appendingPathComponent(data)
            try fm.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data(value.utf8).write(to: file)
        }
        func fixture(_ diskOnly: Bool) throws -> Obj {
            [
                "confirm": true, "allowReload": !diskOnly, "closedOnly": diskOnly, "project": "master",
                "expectedPID": 1, "path": main.path, "candidate": candidate.path,
                "expectedDigest": try Archive.digest(main).key, "candidateDigest": try Archive.digest(candidate).key,
            ]
        }
        let old = try Archive.digest(main).key
        let next = try Archive.digest(candidate).key
        let offline = try MasterReload.Pair(fixture(true))
        let live = try MasterReload.Pair(fixture(false))
        var missing = try fixture(false)
        missing["allowReload"] = false
        try fails("master_consent") { _ = try MasterReload.Pair(missing) }
        let host = Host()
        try fails("test_denied") {
            _ = try MasterReload.perform(live, host: host) { throw Problem("test_denied", "Denied") }
        }
        try check("refused reload does not close anything", host.sends.isEmpty)
        var wrong = try fixture(true)
        wrong["candidate"] = main.path
        try fails("master_path") { _ = try MasterReload.Pair(wrong) }
        try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: stage.path)
        try fails("master_path") { _ = try MasterReload.Pair(fixture(true)) }
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: stage.path)
        let pending = candidate.appendingPathComponent("Alternatives/000/Autosave")
        try fm.createDirectory(at: pending, withIntermediateDirectories: false)
        try Data("pending".utf8).write(to: pending.appendingPathComponent("ProjectData"))
        try fails("master_pending") { try MasterReload.Pair(fixture(true)).verify() }
        try fm.removeItem(at: pending)
        try fails("master_changed") {
            _ = try MasterReload.perform(offline, host: host) {
                try Data("drift".utf8).write(to: candidate.appendingPathComponent(data))
            }
        }
        try Data("after".utf8).write(to: candidate.appendingPathComponent(data))
        host.afterClose = { try Data("close drift".utf8).write(to: main.appendingPathComponent(data)) }
        let conflict = try MasterReload.perform(live, host: host) {}
        try check(
            "post-close edit stops before exchange",
            conflict.str("status") == "uncertain" && conflict.str("code") == "master_changed"
                && conflict.flag("closeSent") && !conflict.flag("swapped") && host.sends == ["close"])
        try Data("before".utf8).write(to: main.appendingPathComponent(data))
        let quiet = Host()
        let committed = try MasterReload.perform(offline, host: quiet) {}
        try check(
            "disk exchange keeps both packages without UI requests",
            quiet.sends.isEmpty && committed.str("status") == "verified" && committed.flag("swapped")
                && committed.str("digest") == next && committed.str("previousDigest") == old
                && !committed.flag("inLogic"))
        try fails("master_changed") { try offline.verify() }
        let failure = Host()
        failure.failedOpen = true
        let ambiguous = try MasterReload.perform(MasterReload.Pair(fixture(false)), host: failure) {}
        try check(
            "no implicit re-open retry or rollback",
            ambiguous.str("status") == "uncertain" && ambiguous.flag("swapped") && !ambiguous.flag("inLogic")
                && failure.sends == ["close", "reopen"] && !ambiguous.flag("retryWithoutInspection"))
        try offline.verify()
        let success = Host()
        let opened = try MasterReload.perform(live, host: success) {}
        try check(
            "same-path reopen returns a new token without claiming sound or save",
            opened.str("project") == "reloaded" && opened.str("status") == "verified" && opened.flag("inLogic")
                && !opened.flag("audioVerified") && !opened.flag("savedByLogic")
                && success.sends == ["close", "reopen"])
        try offline.verify(swapped: true)
        let journal = main.appendingPathComponent("Alternatives/000/Autosave")
        let plugin = journal.appendingPathComponent("2026-01-03 10:32:10Z.pluginData")
        try fm.createDirectory(at: plugin, withIntermediateDirectories: true)
        let song = journal.appendingPathComponent("2026-01-03 10:32:10Z.songData")
        try Data("journal".utf8).write(to: song)
        let state = try MasterReload.cacheState(main)
        try check("recognized journal", state == "journal")
        try fails("master_pending") { try MasterReload.Pair(fixture(true)).verify() }
        let item = plugin.appendingPathComponent("instrument")
        try Data("unsaved".utf8).write(to: item)
        var unsafe = try MasterReload.Pair(fixture(false))
        unsafe.savedJournal = true
        try fails("master_pending") { try unsafe.verify() }
        try fm.removeItem(at: item)
        var liveJournal = try MasterReload.Pair(fixture(false))
        liveJournal.savedJournal = true
        let settling = Host()
        settling.afterClose = { try fm.removeItem(at: journal) }
        let settled = try MasterReload.perform(liveJournal, host: settling) {}
        try check(
            "clean close can settle only the archived journal",
            settled.str("status") == "verified" && settled.str("previousDigest") == next && settled.flag("swapped"))
        try offline.verify()
    }
    static func run() throws {
        try bounce341Checks()
        try archiveReuse()
        try TranscriptionAudioChecks.run()
        try masterReload()
        try outputAudio()
        try edits()
        let row: Obj = [
            "event": "e1", "Status": "Note", "pitch": 60, "velocity": 93, "Position": [1, 1, 1, 1],
            "Length": [0, 1, 0, 0], "ChRaw": 1,
        ]
        let change = try NoteRevision.Edit(["row": 1, "field": "velocity", "expected": 93, "value": 102])
        var next = row
        next["velocity"] = 102
        next["event"] = "e2"
        try NoteRevision.verify([row], [next], edit: change)
        try check("single field note delta", change.row == 0 && change.value == 102)
        for (field, index) in NoteRevision.Edit.fields {
            let column = field.hasPrefix("length") ? "Length" : "Position"
            var fields = row[column] as! [Int]
            let movement = try NoteRevision.Edit([
                "row": 1, "field": field, "expected": fields[index], "value": fields[index] + 1,
            ])
            fields[index] += 1
            var changed = row
            changed[column] = fields
            try NoteRevision.verify([row], [changed], edit: movement)
            changed["velocity"] = 32
            try fails("revision_identity") { try NoteRevision.verify([row], [changed], edit: movement) }
        }
        try fails("revision_event") {
            _ = try NoteRevision.Edit(["row": 1, "field": "positionTicks", "expected": 1, "value": 0])
        }
        let spectrum = try VitalMatrix.wave([1, 0.2, -0.1])
        try check("2048 float wavetable", Data(base64Encoded: spectrum)?.count == 8192)
        try fails("vital_harmonics") { _ = try VitalMatrix.wave([0, 0]) }
        try fails("vital_harmonics") { _ = try VitalMatrix.wave([1.01]) }
        let patch = Data("<alchemypreset>\r\nVersion = 166\r\n<filters>\r\nF1Cut = 0.5400 0.12 3\r\n".utf8)
        let changedPatch = try PresetVariant.alchemy(patch, changes: ["filters.1.F1Cut": 0.61])
        try check(
            "preserve modulation and line endings",
            String(decoding: changedPatch, as: UTF8.self)
                == String(decoding: patch, as: UTF8.self).replacingOccurrences(of: "0.5400", with: "0.6100"))
        try fails("variant_identity") {
            _ = try PresetVariant.alchemy(patch + Data("F1Cut = 0.2500\r\n".utf8), changes: ["filters.1.F1Cut": 0.12])
        }
        let vital = Data(#"{"settings":{"osc_1_tune":-2.5e-2,"test":0.3333333333333333333}}"#.utf8)
        let changedVital = try PresetVariant.vital(vital, changes: ["osc_1_tune": 0.32])
        try check(
            "unrelated Vital digits remain byte-identical",
            String(decoding: changedVital, as: UTF8.self)
                == String(decoding: vital, as: UTF8.self).replacingOccurrences(of: "-2.5e-2", with: "0.32"))
        try fails("revision_event") {
            _ = try NoteRevision.Edit(["row": 1, "field": "pitch", "expected": 60, "value": 60])
        }
        try fails("revision_event") {
            _ = try NoteRevision.Edit(["row": 1, "field": "velocity", "expected": 68, "value": 0])
        }
        try fails("revision_value") { try NoteRevision.verify([row], [row], edit: change) }
        try fails("revision_changed") { try NoteRevision.verify([row, row], [next, next], edit: change) }
        for field in ["Length", "Position", "ChRaw", "pitch", "Status"] {
            var drift = next
            drift[field] = nil
            try fails("revision_identity") { try NoteRevision.verify([row], [drift], edit: change) }
        }
        try check(
            "transient foreground change",
            VisibilitySample.changed(
                initialActive: false, afterActive: false, initialHidden: false, afterHidden: false, activations: 1,
                unhides: 0))
        try check(
            "transient unhide",
            VisibilitySample.changed(
                initialActive: false, afterActive: false, initialHidden: true, afterHidden: true, activations: 0,
                unhides: 1))
        try check(
            "idle application",
            !VisibilitySample.changed(
                initialActive: false, afterActive: false, initialHidden: false, afterHidden: false, activations: 0,
                unhides: 0))
        try check("localized track status does not change identity", trackIdentity("轨道 3“贝斯”，静音") == "轨道 3“贝斯”")
        try check(
            "quoted inner punctuation is preserved", trackIdentity("Track 20 “A, B”, solo") == "Track 20 “A, B”")
        try check("canonical menu ellipsis", norm("MIDI 文件…") == norm("midi文件..."))
        try check("typed locator position", musicalPosition("23 小节 3 个节拍 4 个等份 17 Tick ")?.int("bar") == 23)
        try check("bar-only location", musicalPosition("2 小节 ")?.int("beat") == 1)
        try check("English location", musicalPosition("Region starts at 89 bars 2 beats")?.int("beat") == 2)
        try check("unknown location stays unknown", musicalPosition("0.00 dB") == nil)
        try check("localized frequency value", DisplayValue("1,50 kHz")?.value == 1500)
        try check("negative gain", DisplayValue("−3.5 dB")?.value == -3.5)
        try check("seconds normalize to ms", DisplayValue("1.25 s")?.value == 1250)
        try check("labels are not numeric", DisplayValue("Bass 1") == nil)
        try check("unrecognized unit", DisplayValue("123 bananas") == nil)
        try check("multiple shortcut modifiers", KeyBinding("⌃⌥⇧⌘R")?.chord == "command+control+option+shift+r")
        try check("Chinese punctuation", KeyBinding("⇧。")?.key == ".")
        try check("keypad ambiguity", KeyBinding("1")?.ambiguousKeypad == true)
        try check("unbound command", KeyBinding("") == nil)
        let midi = try MidiMessage.build([
            "action": "notes", "channel": 2,
            "notes": [
                ["pitch": 60, "velocity": 115, "atMs": 70, "durationMs": 200],
                ["pitch": 60, "atMs": 270, "velocity": 90, "durationMs": 300],
            ],
        ])
        try check("MIDI 1.0 UMP note-on and channel", midi.first?.data == 0x2091_3c73)
        try check(
            "note-off precedes adjacent note-on", midi[1].release && midi[1].delay == 270 && midi[2].delay == 270)
        try check("every note has a release", midi.count == 4 && midi.last?.release == true)
        let bend = try MidiMessage.build(["action": "bend", "value": 0])
        try check("signed bend center", bend[0].data == 0x20e0_0040)
        let off = try MidiMessage.build(["action": "release"])
        try check("release sustain and notes", off.map(\.data) == [0x20b0_4000, 0x20b0_7b00])
        try fails("midi_range") {
            _ = try MidiMessage.build(["action": "cc", "channel": 0, "controller": 50, "value": 127])
        }
        try fails("bad_bend") { _ = try MidiMessage.build(["action": "bend", "value": 9000]) }
        try fails("note_overlap") {
            _ = try MidiMessage.build(["action": "notes", "notes": [["pitch": 72], ["pitch": 72, "atMs": 10]]])
        }
        try fails("midi_range") {
            _ = try MidiMessage.build(["action": "notes", "notes": [["pitch": 65, "atMs": 11999, "durationMs": 3]]])
        }
        let grid = try BarGrid(points: [(1, 334), (2, 382), (5, 526), (9, 718)])
        try check("musical grid calibrated", grid.scale == 48 && grid.bar(478) == 4 && grid.x(6) == 574)
        try check("off-grid locator refused", grid.bar(485) == nil)
        try fails("grid_sparse") { _ = try BarGrid(points: [(1, 10), (2, 100)]) }
        try fails("grid_inconsistent") { _ = try BarGrid(points: [(1, 10), (2, 70), (3, 100), (5, 184)]) }
        try fails("grid_coarse") { _ = try BarGrid(points: [(1, 0), (2, 3), (3, 6)]) }
        let control = try MidiMessage.build(["action": "target", "slot": 8, "normalized": 0.5, "learned": true])
        try check("Scripter port 8 targets channel 16 CC 109", control[0].data == 0x20bf_6d40)
        try fails("target_not_prepared") {
            _ = try MidiMessage.build(["action": "target", "slot": 1, "normalized": 0.5])
        }
        let maps: [[String: Any]] = (1...8).map { ["slot": $0, "from": 0.0, "to": 1.0] }
        let ramp = try MidiMessage.build([
            "action": "targetRamp", "learned": true, "targets": maps, "durationMs": 1000, "shape": "smooth",
        ])
        try check(
            "eight ramps fit the UMP buffer",
            ramp.count <= 256 && ramp.filter { $0.delay == 0 }.count == 8
                && ramp.filter { $0.delay == 1000 }.count == 8)
        try check(
            "strict Scripter channel and endpoints",
            ramp.allSatisfy { ($0.data >> 16) == 0x20bf && ((102...109).contains(Int(($0.data >> 8) & 127))) }
                && ramp.filter { $0.delay == 1000 }.allSatisfy { $0.data & 127 == 127 })
        try fails("target_ramp") {
            _ = try MidiMessage.build([
                "action": "targetRamp", "learned": true, "targets": [maps[0], maps[0]], "durationMs": 400,
            ])
        }
        try fails("target_ramp") {
            _ = try MidiMessage.build(["action": "targetRamp", "learned": false, "targets": maps, "durationMs": 400])
        }
        try BridgeCurve.validate([["beat": 0, "value": -3], ["beat": 2, "value": 1]], field: 0)
        try fails("curve_bounds") {
            try BridgeCurve.validate([["beat": 0, "value": -3], ["beat": 2, "value": 7]], field: 0)
        }
        try fails("curve_bounds") {
            try BridgeCurve.validate([["beat": 1, "value": 80], ["beat": 1, "value": 89]], field: 2)
        }
        try fails("curve_count") { try BridgeCurve.validate([["beat": 1, "value": 100]], field: 2) }
        try check("fractional XML time", TimelineReader.time("1152/48000s") == 0.024)
        try check("reject invalid timebase", TimelineReader.time("64/0s") == nil)
        try check("reject malformed gain", TimelineReader.value("-4dB2") == nil)
        try check("read decimal gain", TimelineReader.value("-4.25 dB") == -4.25)
        try fails("automation_xml") {
            _ = try TimelineReader.read(Data(#"<fcpxml version="1.8"><clip>"#.utf8))
        }
        try fails("automation_xml") {
            _ = try TimelineReader.read(Data(#"<!DOCTYPE fcpxml SYSTEM "local.dtd"><fcpxml version="1.8"/>"#.utf8))
        }
        let folder = fm.temporaryDirectory.appendingPathComponent("LogicPilot-test-\(UUID().uuidString)")
        try fm.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: folder) }
        let package = folder.appendingPathComponent("Pilot.logicx")
        try fm.createDirectory(at: package, withIntermediateDirectories: false)
        let file = package.appendingPathComponent("ProjectData")
        try Data("music".utf8).write(to: file)
        let copy = folder.appendingPathComponent("copy.logicx")
        try fm.copyItem(at: package, to: copy)
        let before = try Archive.digest(package)
        let duplicated = try Archive.digest(copy)
        try check(
            "checkpoint identical bytes", before.key == duplicated.key && before.count == 1 && before.bytes == 5)
        try Data("edits".utf8).write(to: file)
        let edited = try Archive.digest(package)
        try check("checkpoint catches equal-length edit", edited.key != before.key)
        try fm.createSymbolicLink(at: package.appendingPathComponent("outside"), withDestinationURL: copy)
        try fails("linked_assets") { _ = try Archive.digest(package) }
        try fails("exists") { _ = try outputURL(copy.path) }
        try fails("invalid_output") { _ = try outputURL(package.appendingPathComponent("render.wav").path) }
        try fails("invalid_output") { _ = try outputURL(folder.appendingPathComponent("render.sh").path) }
        try fails("invalid_path") { _ = try outputURL("relative.wav") }
        let fresh = folder.appendingPathComponent("中文 新文件.wav")
        let u = try outputURL(fresh.path)
        try check("new filename remains unchanged", u.lastPathComponent == fresh.lastPathComponent)
        let acp = folder.appendingPathComponent("one.acp")
        let v1 = folder.appendingPathComponent("one.vital")
        let v2 = folder.appendingPathComponent("two.vital")
        let blob = folder.appendingPathComponent("opaque.pst")
        func localPreset(_ inst: SynthName, _ url: URL) throws -> SynthPresetInspection {
            try SynthPresetInspection(inst, row: ["name": "Test", "path": url.path, "preset": "fixture"])
        }
        try Data(
            "\r\n<alchemypreset>\r\nVersion = 166\r\n<perform>\r\nCont1Lbl = Brightness\r\n<filters>\r\nF1Cut = 0.250 0.00 1\r\n   Depth = 0.8\r\n<source>\r\nSVAOn = 1\r\n<source>\r\nSVAOn = 0\r\n"
                .utf8
        ).write(to: acp)
        let apple = try localPreset(.alchemy, acp)
        try check(
            "Alchemy macros and repeated source groups",
            apple.values.count == 3 && apple.macros.first?.str("name") == "Brightness")
        try check(
            "Stored base value independent of modulation",
            apple.values["filters.1.F1Cut"] == 0.25 && apple.modulated.contains("filters.1.F1Cut"))
        try Data([0xff, 1, 2, 3]).write(to: blob)
        let opaque = try localPreset(.retro, blob)
        try check(
            "Opaque preset compared only by SHA",
            opaque.values.isEmpty && opaque.report([:], other: opaque).flag("identicalFiles"))
        try Data(#"{"synth_version":"1.0","settings":{"filter_1_cutoff":50,"sample":{"path":"/unopened"}}}"#.utf8)
            .write(to: v1)
        try Data(#"{"synth_version":"1.0","settings":{"filter_1_cutoff":55,"hidden":[55]}}"#.utf8).write(to: v2)
        let one = try localPreset(.vital, v1)
        let two = try localPreset(.vital, v2)
        let diff = one.report([:], other: two)
        try check("Vital sample path never traversed", one.values.count == 1)
        try check("Comparable Vital values", (diff["differences"] as? [Obj])?.first?.int("rawDelta") == 5)
        try Data(#"{"synth_version":"1.1","settings":{"filter_1_cutoff":56}}"#.utf8).write(to: v2)
        let other = try localPreset(.vital, v2)
        try check(
            "No numeric delta across versions",
            (one.report([:], other: other)["differences"] as? [Obj])?.first?["rawDelta"] == nil)
        try Data("not a preset".utf8).write(to: v2)
        try fails("preset_format") { _ = try localPreset(.vital, v2) }
        try fails("preset_file") { _ = try localPreset(.vital, blob) }
        let index = SynthParameterIndex(
            .retro,
            order: [
                "ControlSurfaceParameterOrder": ["0 Attack", "1 Filter", "2 Resonance", "3 Unknown", "4 Attack"],
                "SmartControlsParameterOrder": ["0 Attack"],
            ],
            layout: [
                [
                    "sectionName": "Filter",
                    "groups": [
                        [
                            "parameters": [
                                ["parameterID": 1, "name": "Attack", "preferredControlType": "knob"] as Obj,
                                ["parameterID": 2, "name": "Wrong"] as Obj,
                                ["parameterID": 3, "name": "Resonance"] as Obj,
                                ["parameterID": 3, "name": "Resonance"] as Obj, ["parameterID": 4] as Obj,
                            ]
                        ]
                    ],
                ] as Obj
            ])
        try check(
            "editor to surface needs ID and label",
            index.surface.count == 5 && index.surface[0].flag("crossChecked") && index.surface[0].int("editorID") == 1
        )
        try check("inconsistent names stay unbound", index.surface[1]["editorID"] == nil)
        try check("duplicate editor IDs stay unbound", index.surface[2]["editorID"] == nil)
        try check("no invented labels", index.unnamed == 1 && !index.surface[3].flag("crossChecked"))
        try check("duplicate name detected", !index.surface[0].flag("uniqueLabel"))
        try check("smart controls separate", index.smart.count == 1 && index.smart[0].flag("uniqueLabel"))
        try check("localized cutoff", SynthCatalog.matchesQuery("截止", "Filter 1 Cutoff"))
        try check("localized bass", SynthCatalog.matchesQuery("贝斯", "Classic Bass"))
        try check("localized ADSR", SynthCatalog.matchesQuery("包络", "Amp Env Attack"))
        let controlInfo: Obj = [
            "ref": "w/a/hash", "name": "Cutoff", "role": "AXSlider", "raw": 42.0, "minRaw": 0, "maxRaw": 100,
            "display": "1.2 kHz", "writable": true,
        ]
        var edit: Obj = ["name": "Cutoff", "expected": 42.0, "ref": "w/a/hash", "value": 2300.0, "unit": "hz"]
        let move = try SynthMove(edit, live: controlInfo)
        let plan = try SynthMove.token([move], ["project": "p1", "instrument": "retro"])
        let newer = try SynthMove.token([move], ["project": "p2", "instrument": "retro"])
        try check("synth plan is project bound", plan != newer)
        try check(
            "undo binds the post-change value",
            move.undo(55).int("value") == 42 && move.undo(55).int("expected") == 55)
        try fails("synth_duplicate") { _ = try SynthMove.token([move, move], [:]) }
        edit["unit"] = "ms"
        try fails("synth_unit") { _ = try SynthMove(edit, live: controlInfo) }
        edit["unit"] = "raw"
        try fails("synth_range") { _ = try SynthMove(edit, live: controlInfo) }
        edit["expected"] = 30
        try fails("synth_changed") { _ = try SynthMove(edit, live: controlInfo) }
        edit["expected"] = 42
        edit["name"] = "Blend"
        try fails("synth_changed") { _ = try SynthMove(edit, live: controlInfo) }
        let score = try VitalScore(
            [
                "notes": [
                    ["pitch": 48, "startMs": 10, "durationMs": 20], ["pitch": 48, "startMs": 30, "durationMs": 60],
                ]
            ], style: "bass")
        try check(
            "Vital note boundary releases first",
            score.events.count == 4 && score.events[1].at == 1440 && !score.events[1].on && score.events[2].on)
        try fails("phrase_overlap") {
            _ = try VitalScore(
                [
                    "notes": [
                        ["pitch": 48, "startMs": 10, "durationMs": 100],
                        ["pitch": 48, "startMs": 50, "durationMs": 70],
                    ]
                ], style: "keys")
        }
        try fails("phrase_tail") {
            _ = try VitalScore(["notes": [["pitch": 66, "startMs": 10500, "durationMs": 1000]]], style: "keys")
        }
        try fails("vital_name") { _ = try VitalDesign(["name": "../clipboard"]) }
        try fails("vital_range") { _ = try VitalDesign(["controls": ["unison": 2.3]]) }
        try fails("vital_template") { _ = try VitalDesign([:]).make([:]) }
        try fails("vital_mismatch") { try VitalHost.match(["filter_1_on": 1.0], ["filter_1_on": 0.0]) }
        try check(
            "Vital recipe has explicit bounds for every control",
            Set(VitalDesign.keys) == Set(VitalDesign.bounds.keys))
        for shape in VitalDesign.waves {
            let encoded = VitalDesign.waveData(shape, 0.3)
            try check(
                "one cycle of finite, bounded " + shape,
                Data(base64Encoded: encoded)?.withUnsafeBytes { raw in
                    let wave = raw.bindMemory(to: Float.self)
                    return wave.count == 2048 && wave.allSatisfy { $0.isFinite && abs($0) < 1 }
                        && wave.contains { abs($0) > 0.8 }
                } == true)
        }
        let signal = (0..<48000).map { Float(0.5 * sin(2 * Double.pi * 440 * Double($0) / 48000)) }
        let measurement = try VitalSamples(left: signal, right: signal.map { -$0 }).measure()
        try check("power centroid of a 440 Hz tone", abs((measurement.number("powerCentroidHz") ?? 0) - 440) < 1)
        try check("known anti-phase", abs((measurement.number("correlation") ?? 0) + 1) < 0.0001)
        try check("peak calibration at half scale", measurement.number("peakDbFS") == (-6.02))
        try fails("vital_silent") { _ = try VitalSamples(left: [0], right: [0]).measure() }
        try fails("vital_samples") { _ = try VitalSamples(left: [.nan], right: [0]).measure() }
        try check(
            "watching in Logic is not a takeover",
            ControlMode.inputIssue(front: true, pointerDown: false, role: "AXLayoutArea", editable: false) == nil)
        try check(
            "ignore another app's drag",
            ControlMode.inputIssue(front: false, pointerDown: true, role: "AXTextField", editable: true) == nil)
        try check(
            "protect Logic drag",
            ControlMode.inputIssue(front: true, pointerDown: true, role: "AXSlider", editable: true) == "pointer_down"
        )
        try check(
            "protect inline rename",
            ControlMode.inputIssue(front: true, pointerDown: false, role: "AXTextField", editable: true)
                == "text_editing")
        try check(
            "protect tracked menu",
            ControlMode.inputIssue(front: true, pointerDown: false, role: "AXMenuItem", editable: false)
                == "menu_tracking")
        let panel: Obj = ["title": "Logic Pilot", "finished": false]
        try check(
            "show an opted-in panel for foreground Logic",
            ProgressPanel.shouldShow(panel, front: true, hidden: false, sameProject: true))
        try check(
            "hide panel when Logic is inactive",
            !ProgressPanel.shouldShow(panel, front: false, hidden: false, sameProject: true))
        let auto: Obj = ["project": "named", "automaticWindow": true]
        try check(
            "auto-open over Codex for this named project",
            ProgressPanel.shouldShow(auto, front: false, hidden: false, sameProject: true, codexFront: true))
        try check(
            "no auto panel over unrelated foreground apps",
            !ProgressPanel.shouldShow(auto, front: false, hidden: false, sameProject: true))
        try check(
            "no auto panel during offline work",
            !ProgressPanel.shouldShow(
                ["automaticWindow": true], front: false, hidden: false, sameProject: true, codexFront: true))
        try check(
            "do not show another project's task over Codex",
            !ProgressPanel.shouldShow(auto, front: false, hidden: false, sameProject: false, codexFront: true))
        try check(
            "no panel over another project",
            !ProgressPanel.shouldShow(panel, front: true, hidden: false, sameProject: false))
        try check(
            "no panel when Logic is hidden",
            !ProgressPanel.shouldShow(panel, front: true, hidden: true, sameProject: true))
        try check(
            "panel closes after completion",
            !ProgressPanel.shouldShow(["finished": true], front: true, hidden: false, sameProject: true))
        let a = try ExclusiveAccess()
        do {
            try fails("busy") {
                let b = try ExclusiveAccess()
                b.release()
            }
        } catch {
            a.release()
            throw error
        }
        a.release()
        let b = try ExclusiveAccess()
        b.release()
        try check("lock released", true)
        print("\(count) native checks passed")
    }
}
