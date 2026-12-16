import AppKit
import CryptoKit
import Foundation

extension SurfaceMIDI {
    /// A surface is a physical bank, not an absolute track list. For writes we
    /// require both the surface label and a full, unique AX track identity.
    func apply(_ a: Obj, client: Int32) throws -> Obj {
        let action = try a.require("action")
        let before = snapshot
        let commands = try before.validatedFrames(a)
        let s = try Session()
        let w = try s.allowProjectWrite(
            a, stopRequired: !["play", "stop"].contains(action), main: true, allowTransport: action == "stop")
        guard s.soleSurfaceProject(w) else { throw Problem("mcu_projects", "Use one unambiguous current project.") }
        let toolbar = try Toolbar(w)
        guard toolbar.toggle("record") == false else {
            throw Problem("recording", "Do not dispatch surface commands into a recording.")
        }
        var expectedSwitch: Bool?
        var base: Obj = ["action": action, "bank": before.bank, "project": w.projectRef]
        var stripIndex: Int?
        switch action {
        case "play", "stop", "metronome", "cycle":
            let key = action == "stop" ? "play" : action
            guard let initial = toolbar.toggle(key) else {
                throw Problem("transport_hidden", "Expose this transport switch to confirm its state.")
            }
            let desired = (key == "play") ? action == "play" : a.flag("enabled")
            if initial == desired {
                return verified(["changed": false, "action": action], "Logic already reports the requested state.")
            }
            if key != "play" && commands.isEmpty {
                throw Problem("mcu_disagreement", "Control bar and feedback do not agree. Refresh before toggling.")
            }
            expectedSwitch = desired
        case "save":
            guard !w.temporaryProject, let url = w.file, url.pathExtension.lowercased() == "logicx",
                fm.isWritableFile(atPath: url.path),
                let dirty = w.element.ref("AXCloseButton")?.bool("AXEdited")
            else {
                throw Problem(
                    "save_as_required",
                    "Save As a named, writable Logic package first. Never send SAVE to an untitled project.")
            }
            if !dirty {
                return verified(["changed": false, "path": url.path], "Logic's dirty indicator is already clear.")
            }
            guard let file = try? Archive.source(w), file == url else {
                throw Problem("save_bundle", "Only standard Logic packages are supported.")
            }
            let checkpoint = try a.require("checkpoint")
            guard try Archive.matches(checkpoint, w) else {
                throw Problem("checkpoint_changed", "Use a fresh verified project checkpoint for this hardware save.")
            }
            base["path"] = url.path
            base["checkpoint"] = checkpoint
            base["savedBefore"] = try SurfaceProjectFile.digest(url)
        case "mute", "solo", "select", "fader":
            let map = try Arrangement(w)
            let t = try map.target(a)
            let label = a.str("expectedLabel")
            let i = a.int("strip") - 1
            guard !label.isEmpty, t.name == label, map.tracks.filter({ $0.name == label }).count == 1,
                t.name.utf8.count <= 7
            else {
                throw Problem(
                    "strip_identity",
                    "A full unique AX name must match the surface label. Use logic_tracks for long, truncated or duplicate names."
                )
            }
            let field = action == "fader" ? "volume" : action
            guard let value = t.controls[field]?.number else {
                throw Problem("control_missing", "The track control does not expose a value.")
            }
            base["before"] = value
            base["name"] = t.name
            if action == "fader" {
                guard let old = before.faders[i], let db = t.controls[field].flatMap({ faderDB($0) }), db.isFinite
                else {
                    throw Problem("fader_unknown", "No finite fader evidence.")
                }
                base["beforeDb"] = db
                base["beforeRaw"] = old
                if a.int("raw") == old { return verified(base, "No change to the surface fader was requested.") }
            } else {
                let desired = action == "select" || a.flag("enabled")
                let actual = (action == "select" ? t.selected : value != 0)
                if actual == desired {
                    return verified(
                        ["changed": false, "action": action], "Logic already reports the requested state.")
                }
                if commands.isEmpty {
                    throw Problem("mcu_disagreement", "Switch feedback and track header disagree.")
                }
                expectedSwitch = desired
            }
            stripIndex = i
        case "bank": break
        default: throw Problem("mcu_control", "Unsupported action.")
        }
        s.refresh()
        let fresh = try s.allowProjectWrite(a, stopRequired: !["play", "stop"].contains(action))
        guard fresh.key == w.key, s.soleSurfaceProject(fresh) else {
            throw Problem("project_changed", "Target window changed.")
        }
        let finalBar = try Toolbar(fresh)
        guard finalBar.toggle("record") == false else {
            throw Problem("recording", "Cannot verify that recording is stopped.")
        }
        if ["play", "stop", "cycle", "metronome"].contains(action) {
            let key = action == "stop" ? "play" : action
            guard let expectedSwitch, finalBar.toggle(key) == !expectedSwitch else {
                throw Problem("transport_changed", "Transport changed during preflight. Refresh it first.")
            }
        }
        if let i = stripIndex {
            let t = try Arrangement(fresh).target(a)
            let property = action == "fader" ? "volume" : action
            guard t.name == before.label(i), sameScalar(t.controls[property]?.number, base["before"]) else {
                throw Problem("strip_changed", "Refresh the target strip.")
            }
        }
        if action == "save" {
            guard let file = fresh.file, fresh.element.ref("AXCloseButton")?.bool("AXEdited") == true,
                !fresh.temporaryProject, try SurfaceProjectFile.digest(file) == base.str("savedBefore")
            else { throw Problem("save_changed", "The project file changed. Do not save without checking.") }
        }
        try SurfaceService.checkAlive(a, client)
        try perform(a, expected: commands)
        base["messages"] = commands.count
        let checked = waitFor(action == "save" ? 6 : 1.35, step: 115) { () -> Obj? in
            s.refresh()
            guard s.windowsAccessible, let actual = s.arrange, actual.key == w.key, s.modalWindow == nil else {
                return nil
            }
            let current = self.snapshot
            guard current.session == before.session else { return nil }
            switch action {
            case "bank":
                guard current.bank != before.bank, current.hasLCD else { return nil }
                return ["newBank": current.bank, "strips": (0..<8).map { current.strip($0) }]
            case "save":
                guard let file = actual.file, file == w.file,
                    actual.element.ref("AXCloseButton")?.bool("AXEdited") == false,
                    let after = try? SurfaceProjectFile.digest(file), after != base.str("savedBefore")
                else { return nil }
                return ["savedAfter": after, "edited": false, "refreshedProject": actual.projectRef]
            case "play", "stop", "metronome", "cycle":
                let k = action == "stop" ? "play" : action
                guard let t = try? Toolbar(actual), let value = t.toggle(k), value == expectedSwitch else {
                    return nil
                }
                return ["after": value, "switch": k]
            default:
                guard current.bank == before.bank, let i = stripIndex, let map = try? Arrangement(actual),
                    let target = try? map.target(a), target.name == before.label(i)
                else { return nil }
                if action == "fader" {
                    guard let new = current.faders[i], abs(new - a.int("raw")) <= 16,
                        let db = target.controls["volume"].flatMap({ faderDB($0) }), db != base.number("beforeDb")
                    else { return nil }
                    return ["actualRaw": new, "afterDb": db]
                }
                guard let desired = expectedSwitch, let code = MCUState.strips[action],
                    current.lamp(code + UInt8(i)) == (desired ? "on" : "off")
                else { return nil }
                let state = action == "select" ? target.selected : target.controls[action]?.number.map { $0 != 0 }
                return state == desired ? ["after": desired] : nil
            }
        }
        if let checked = checked {
            base.merge(checked, uniquingKeysWith: { _, v in v })
            return verified(
                base,
                action == "save"
                    ? "The named project’s ProjectData SHA-256 changed and Logic cleared the edited flag."
                    : action == "bank"
                        ? "MCU LCD bank fingerprint changed." : "The requested change was read back in Logic.")
        }
        base["retryWithoutInspection"] = false
        return sent(
            base,
            "MCU messages were sent but the expected state was not observed. Do not automatically repeat this command."
        )
    }
}

extension Session {
    func soleSurfaceProject(_ w: Window) -> Bool {
        guard winList.filter({ $0.isTracks }).count == 1 else { return false }
        return !winList.contains { other in
            guard let url = other.file, url.pathExtension.lowercased() == "logicx" else { return false }
            return url != w.file
        }
    }
}

enum SurfaceProjectFile {
    /// A timestamp change alone is insufficient to claim that project contents changed.
    static func digest(_ base: URL) throws -> String {
        let file = base.appendingPathComponent("Alternatives/000/ProjectData")
        let meta = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard meta.isRegularFile == true, meta.isSymbolicLink != true, let size = meta.fileSize,
            size > 0, size <= 2_147_483_648,
            file.resolvingSymlinksInPath().path.hasPrefix(base.resolvingSymlinksInPath().path + "/")
        else {
            throw Problem("save_unknown", "No regular ProjectData within the named project.")
        }
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var hash = SHA256()
        var count = 0
        while let chunk = try handle.read(upToCount: 1024 * 1024), !chunk.isEmpty {
            count += chunk.count
            guard count <= size else { throw Problem("save_changed", "File grew while verifying.") }
            hash.update(data: chunk)
        }
        guard count == size else { throw Problem("save_changed", "File changed while verifying.") }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }
}
